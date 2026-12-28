import { readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from './store.mjs';
import { syncProjection } from './projection.mjs';
import { verifyChecks } from './kernel.mjs';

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
    result={outcomes,logId,totalLines:lines.length,tail:outcomes.every(c=>c.passed)?[]:lines.slice(-12).map(l=>({...l,line:l.line.slice(0,400)})),note:'Candidate feedback only. Final acceptance uses a fresh checkout. Use check-log LOG_ID for more output.'};
    return result;
  }catch(e){error=e.message;throw e;}
  finally{
    store.event(meta.id,'context.tool',{action:'check',args:{query},ms:Math.round(performance.now()-started),resultBytes:result?Buffer.byteLength(JSON.stringify(result)):0,scope:'execution-workspace',returned:result?.outcomes.length??null,error:error??null});store.close();
  }
}
