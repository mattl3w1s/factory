import { readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from './store.mjs';
import { syncProjection } from './projection.mjs';
import { verifyChecks } from './kernel.mjs';

const lastLines=lines=>lines.slice(-12).map(l=>({...l,line:l.line.slice(0,400)}));
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
function clip(text,max){
  while(bytes(text)>max)text=text.slice(0,Math.floor(text.length*max/bytes(text)));
  return text;
}
// Each TAP "not ok" line with its YAML diagnostic, without TODO/SKIP or parents that only report subtests.
function tapFailures(lines){
  const found=[];
  for(let i=0;i<lines.length;i++){
    const match=/^(\s*)not ok \d+\b(.*)$/.exec(lines[i]);
    if(!match||/# (TODO|SKIP)\b/i.test(match[2]))continue;
    const block=[lines[i].trim()],indent=match[1]+'  ';
    if(lines[i+1]===indent+'---')for(let j=i+2;j<lines.length&&lines[j]!==indent+'...';j++){
      if(!lines[j].startsWith(indent+'duration_ms:'))block.push(lines[j].slice(match[1].length).slice(0,400));
    }
    found.push(block.join('\n'));
  }
  const leaves=found.filter(b=>!b.includes("failureType: 'subtestsFailed'"));
  return leaves.length?leaves:found;
}

// Failing TAP checks get their first failures within 4 KB; other output keeps the last lines.
export function selectFeedback(lines,outcomes){
  if(outcomes.every(c=>c.passed))return {tail:[]};
  const failed=[...new Set(outcomes.filter(c=>!c.passed).map(c=>c.id))].map(id=>{
    const own=lines.filter(l=>l.id===id);
    return {id,own,failures:tapFailures(own.filter(l=>l.channel==='stdout').map(l=>l.line))};
  });
  if(!failed.some(c=>c.failures.length))return {tail:lastLines(lines)};
  const tail=[];let omitted=0;
  const add=(entry)=>bytes([...tail,entry])<=4096&&Boolean(tail.push(entry));
  // Failed checks without TAP failures keep a short end of their output, so they are not hidden.
  for(const {id,own,failures} of failed)if(!failures.length&&own.length){
    let text=lastLines(own).map(l=>l.line).join('\n');
    while(bytes(text)>800)text=text.slice(Math.ceil((bytes(text)-800)/6));
    add({id,channel:'tail',line:text});
  }
  for(const {id,failures} of failed)for(const block of failures){
    if(omitted||!add({id,channel:'stdout',line:clip(block,1200)}))omitted++;
  }
  return {tail,selection:'tap-failures',omittedFailures:omitted};
}

export async function invokeContextCheck(session,query='',signal){
  const meta=JSON.parse(readFileSync(session,'utf8'));
  const checks=(meta.checks||[]).filter(c=>!query||query==='*'||c.id===query);
  if(!checks.length)throw Error('No matching configured checks');
  const store=new Store(meta.dataRoot),started=performance.now(),logId=randomUUID();
  const lines=[];let result,error;
  try{
    const sync=syncProjection(meta);if(sync)store.event(meta.id,'projection.sync',sync);
    const outcomes=await verifyChecks(meta.repo,checks,(kind,payload)=>{
      store.event(meta.id,'feedback.'+kind,payload);
      if(kind==='check.output')lines.push({id:payload.id,channel:payload.channel,line:payload.line});
    },signal,{runId:meta.id});
    writeFileSync(join(meta.runRoot,'feedback-'+logId+'.json'),JSON.stringify(lines),{mode:0o600});
    result={outcomes,logId,totalLines:lines.length,...selectFeedback(lines,outcomes),note:'Candidate feedback only. Final acceptance uses a fresh checkout. Use check-log LOG_ID for more output.'};
    return result;
  }catch(e){error=e.message;throw e;}
  finally{
    store.event(meta.id,'context.tool',{action:'check',args:{query},ms:Math.round(performance.now()-started),resultBytes:result?Buffer.byteLength(JSON.stringify(result)):0,scope:'execution-workspace',returned:result?.outcomes.length??null,error:error??null});store.close();
  }
}
