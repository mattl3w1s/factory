#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const overrides = ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_OAUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'];
function cleanEnv(source) {
  const env={...source};
  for(const key of overrides) delete env[key];
  return env;
}
function validAuth(status) {
  return status?.loggedIn===true && status.authMethod==='claude.ai' &&
    status.apiProvider==='firstParty' && ['pro','max','ultra'].includes(String(status.subscriptionType).toLowerCase());
}
// Sonnet is the default. Haiku or Opus run only when a caller names them; choose the cheapest one that does the job.
const allowedModel=/^(haiku|sonnet|opus|claude-(haiku|sonnet|opus)-[a-zA-Z0-9.-]+)$/;
function selectModel(args) {
  const separator=args.indexOf('--');
  const options=separator<0?args:args.slice(0,separator);
  const remainder=separator<0?[]:args.slice(separator);
  let explicit;
  for(let i=0;i<options.length;i++){
    const a=options[i];
    if(a==='--model'||a.startsWith('--model=')){
      if(explicit!==undefined)throw Error('Multiple model selectors are not allowed.');
      explicit=a==='--model'?options[++i]:a.slice(8);
      if(!explicit)throw Error('Missing Claude model.');
    }
    if(a==='--fallback-model'||a.startsWith('--fallback-model='))throw Error('Automatic model fallback is not allowed for this plan-only wrapper.');
  }
  if(explicit!==undefined && !allowedModel.test(explicit))throw Error('The plan-only wrapper allows Haiku, Sonnet or Opus; other models require a separate explicit configuration decision.');
  return explicit===undefined?['--model','sonnet',...options,...remainder]:args;
}
function selfTest() {
  const good={loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'};
  assert.equal(validAuth(good),true);
  assert.equal(validAuth({...good,subscriptionType:null}),false);
  assert.equal(validAuth({...good,authMethod:'api_key'}),false);
  assert.equal(validAuth({...good,authMethod:'oauth_token'}),false);
  assert.equal(validAuth({...good,apiProvider:'bedrock'}),false);
  assert.equal(validAuth({...good,loggedIn:false}),false);
  assert.deepEqual(cleanEnv({HOME:'/example',ANTHROPIC_API_KEY:'fake',CLAUDE_CODE_OAUTH_TOKEN:'fake',ANTHROPIC_BASE_URL:'fake'}),{HOME:'/example'});
  assert.deepEqual(selectModel(['-p','--','hello']),['--model','sonnet','-p','--','hello']);
  for(const model of ['haiku','sonnet','opus','claude-haiku-5-5','claude-opus-5-6'])
    assert.deepEqual(selectModel(['-p','--model',model,'--','hello']),['-p','--model',model,'--','hello']);
  for(const model of ['fable','claude-fable-5-2','gpt-5','opus[1m]','haiku,fable'])
    assert.throws(()=>selectModel(['-p','--model',model,'--','hello']));
  assert.throws(()=>selectModel(['-p','--model=']));
  assert.throws(()=>selectModel(['-p','--fallback-model','haiku','--','hello']));
  assert.throws(()=>selectModel(['-p','--model=sonnet','--model','haiku']));
  console.log('Claude subscription preflight and model selection checks passed');
}
function main(){
  const args=process.argv.slice(2);
  if(args.length===1 && args[0]==='--self-test')return selfTest();
  const env=cleanEnv(process.env);
  const bin=env.FACTORY_CLAUDE_REAL_BIN||'claude';
  if(args.length===1 && args[0]==='--version'){
    const v=spawnSync(bin,args,{env,stdio:'inherit'});process.exitCode=v.status??1;return;
  }
  if(env.FACTORY_CLAUDE_PLAN_ONLY!=='1') throw Error('Confirm paid extra usage is disabled in your Claude account, then set FACTORY_CLAUDE_PLAN_ONLY=1.');
  const r=spawnSync(bin,['auth','status'],{env,encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
  let status;
  try{status=JSON.parse(r.stdout??'');}catch{}
  if(r.status!==0||!validAuth(status)) throw Error('Claude subscription preflight failed: sign in through the official Claude Code CLI; first-party Pro/Max/Ultra subscription must be reported. No inference invoked.');
  if(args.length===1 && args[0]==='--check') {
    console.log(JSON.stringify({ready:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:String(status.subscriptionType).toLowerCase(),requestedModel:'sonnet',extraUsage:'operator-confirmed-disabled-not-independently-verified'}));return;
  }
  if(!args.includes('-p')&&!args.includes('--print')) throw Error('Wrapper only supports headless Claude Code invocation.');
  // Never output the authentication response: it can contain personal/account metadata.
  const out=spawnSync(bin,selectModel(args),{env,stdio:'inherit'});
  process.exitCode=out.status??1;
}
try{main()}catch(e){console.error(e.message);process.exitCode=1;}
