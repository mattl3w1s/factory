import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const providers = ['mock','pi','claude','cursor'];
export const validModel=model=>/^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,150}$/.test(model);
// `review` selects the reviewer session: read-only where the client can enforce it.
export function commandFor({adapter, model, prompt, contextSession, review}) {
  if (model && !validModel(model)) throw Error('Invalid model identifier');
  const modelArgs = model ? ['--model',model] : [];
  switch(adapter) {
    case 'pi': {
      // Honor the user's configured Pi providers/packages by default.
      // Clean-room experiments can opt out of ambient extensions and load a pinned list.
      const isolated=process.env.FACTORY_PI_NO_EXTENSIONS==='1';
      let extensions=[];
      if(process.env.FACTORY_PI_EXTENSIONS){
        extensions=JSON.parse(process.env.FACTORY_PI_EXTENSIONS);
        if(!Array.isArray(extensions)||!extensions.every(x=>typeof x==='string'&&x.trim()&&!x.startsWith('-')))throw Error('FACTORY_PI_EXTENSIONS must be a JSON array of extension paths or sources');
      }
      return {cmd:process.env.FACTORY_PI_BIN || 'pi',args:['--mode','json','--no-session',...(isolated?['--no-extensions']:[]),...extensions.flatMap(x=>['-e',x]),...(contextSession?['-e',fileURLToPath(new URL('../extensions/context.ts',import.meta.url))]:[]),...(review?['--tools','read,grep,find,ls','--no-mcp','--no-context-files','--no-skills','--no-approve']:[]),...modelArgs,'--',prompt]};
    }
    case 'claude': {
      // The reviewer ignores repository instructions, hooks and settings, which the
      // patch under review could have changed, and can only read its own checkout.
      if(review)return {cmd:process.env.FACTORY_CLAUDE_BIN || 'claude', args:['-p','--verbose','--output-format','stream-json','--restricted','--safe-mode','--strict-mcp-config','--disable-slash-commands','--tools','Read,Grep,Glob','--permission-mode','default','--max-turns','25',...modelArgs,'--',prompt]};
      // The user's skills and MCP connectors are honored by default. Opting out
      // shrinks the context carried on every turn; built-in tools are unchanged.
      const lean=process.env.FACTORY_CLAUDE_NO_EXTENSIONS==='1'?['--strict-mcp-config','--disable-slash-commands']:[];
      return {cmd:process.env.FACTORY_CLAUDE_BIN || 'claude', args:['-p','--verbose','--output-format','stream-json','--permission-mode','acceptEdits',...lean,'--max-turns','25',...modelArgs,'--',prompt]};
    }
    case 'cursor': return {cmd:process.env.FACTORY_CURSOR_BIN || 'agent', args:['--print','--output-format','stream-json',...modelArgs,'--',prompt]};
    default: throw Error('Unknown native adapter');
  }
}

// A reported price is an estimate, not a subscription invoice.
// Count final assistant messages only, not incremental stream updates.
export function usageFrom(adapter, event) {
  if (adapter==='pi' && event.type==='message_end' && event.message?.role==='assistant') {
    const u=event.message.usage;
    // Some provider bridges report zero-filled placeholder usage. Do not count an entirely empty observation as measured zero.
    if(u && [u.input,u.output,u.cacheRead,u.cacheWrite,u.cost?.total].some(n=>typeof n==='number'&&n>0)) return {kind:'delta',input:u.input,output:u.output,cacheRead:u.cacheRead,cacheWrite:u.cacheWrite,usd:u.cost?.total};
  }
  if (adapter==='claude' && event.type==='result') {
    const u=event.usage || {};
    return {kind:'total',input:u.input_tokens,output:u.output_tokens,cacheRead:u.cache_read_input_tokens,cacheWrite:u.cache_creation_input_tokens,usd:event.total_cost_usd};
  }
  if (adapter==='cursor' && event.type==='result') {
    const u=event.usage || event.usageData;
    if(u) return {kind:'total',input:u.input_tokens ?? u.inputTokens,output:u.output_tokens ?? u.outputTokens,cacheRead:u.cache_read_input_tokens ?? u.cacheReadTokens,cacheWrite:u.cache_creation_input_tokens ?? u.cacheWriteTokens};
  }
  return null;
}
export function mergeUsage(previous, observation) {
  const result={...previous};
  for(const key of ['input','output','cacheRead','cacheWrite','usd']) {
    const v=observation[key];
    if(typeof v==='number' && Number.isFinite(v) && v>=0) result[key]=observation.kind==='total'?v:(result[key]??0)+v;
  }
  return result;
}

// A sum with any unknown part is unknown (the key is absent), never zero.
export function sumUsage(a,b) {
  const result={};
  for(const key of ['input','output','cacheRead','cacheWrite','usd'])if(typeof a[key]==='number'&&typeof b[key]==='number')result[key]=a[key]+b[key];
  return result;
}

// The client's own final answer. Tool output and echoed prompts are never read.
export function answerFrom(adapter,event) {
  if((adapter==='claude'||adapter==='cursor') && event.type==='result') return {ok:!event.is_error&&(event.subtype===undefined||event.subtype==='success'),text:typeof event.result==='string'?event.result:''};
  if(adapter==='pi' && event.type==='message_end' && event.message?.role==='assistant') {
    const content=Array.isArray(event.message.content)?event.message.content:[];
    return {ok:!['error','aborted','length'].includes(event.message.stopReason),text:content.filter(c=>c?.type==='text').map(c=>c.text).join('')};
  }
  return null;
}
export async function reviewNative(spec, cwd, emit, signal) {
  let answer,model;
  const {code}=await solveNative({...spec,review:true,contextSession:undefined},cwd,(kind,payload)=>{
    if(kind==='provider.stdout'){
      answer=answerFrom(spec.adapter,payload)??answer;
      const reported=payload.model??payload.message?.model;
      if(typeof reported==='string'&&validModel(reported))model=reported;
    }
    emit(kind,payload);
  },signal);
  return {code:answer?.ok===false?code||1:code,text:answer?.text??'',model};
}

// Native CLI auth is deliberately delegated to the vendor. No copied OAuth tokens.
export function nativeEnv(adapter) {
  const env={...process.env};
  if(adapter==='claude' && process.env.FACTORY_CLAUDE_AUTH!=='api') {
    for(const key of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY']) delete env[key];
  }
  if(adapter==='cursor' && process.env.FACTORY_CURSOR_AUTH!=='api') delete env.CURSOR_API_KEY;
  return env;
}
export async function solveNative(spec, cwd, emit, signal) {
  if(process.env.FACTORY_TRUST_NATIVE!=='1') throw Error('Native agents have host permissions. Set FACTORY_TRUST_NATIVE=1 only for trusted repositories and clients.');
  const {cmd,args}=commandFor(spec);
  const env=nativeEnv(spec.adapter);
  delete env.FACTORY_CONTEXT_SESSION;
  if(spec.contextSession)env.FACTORY_CONTEXT_SESSION=spec.contextSession;
  return await runProcess(cmd,args,{cwd,env,signal,timeoutMs:spec.timeoutMs,onLine:(channel,line)=>{
    let event;
    if(channel==='stdout') { try { event=JSON.parse(line); } catch {} }
    emit('provider.'+channel,event??{text:line});
    if(event) {
      const u=usageFrom(spec.adapter,event);
      if(u) emit('usage',u);
    }
  }});
}
export function runProcess(cmd,args,{cwd,env,signal,timeoutMs=300000,onLine=()=>{},maxBytes=16*1024*1024}={}) {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted) return reject(Error('Cancelled'));
    const child=spawn(cmd,args,{cwd,env,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32'});
    let bytes=0,reason=null,killTimer,drainTimer;
    function kill(sig){try{if(process.platform!=='win32' && child.pid) process.kill(-child.pid,sig); else child.kill(sig);}catch{}}
    function stop(why){if(reason)return; reason=why; kill('SIGTERM'); killTimer=setTimeout(()=>kill('SIGKILL'),1500); killTimer.unref();}
    const timeout=setTimeout(()=>stop('Timeout'),timeoutMs);
    const abort=()=>stop('Cancelled');
    signal?.addEventListener('abort',abort,{once:true});
    for(const channel of ['stdout','stderr']){
      child[channel].on('data',chunk=>{bytes+=chunk.length;if(bytes>maxBytes)stop('Output limit exceeded');});
      const lines=createInterface({input:child[channel],crlfDelay:Infinity});
      lines.on('line',line=>{if(bytes<=maxBytes)onLine(channel,line);});
    }
    function cleanup(){clearTimeout(timeout);clearTimeout(killTimer);clearTimeout(drainTimer);signal?.removeEventListener('abort',abort);}
    // The client has exited: it cannot time out any more. Give inherited pipes a
    // moment to drain, then kill whatever in the group still holds them.
    child.once('exit',()=>{clearTimeout(timeout);drainTimer=setTimeout(()=>kill('SIGKILL'),1500);});
    child.once('error',err=>{cleanup();reject(err);});
    child.once('close',(code,sig)=>{cleanup(); if(process.platform!=='win32')kill('SIGKILL'); if(reason)reject(Error(reason));else resolve({code,signal:sig});});
  });
}
