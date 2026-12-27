// Read-only summary of coordination/queue.json for the dashboard. Reads the
// committed file through git, so the checkout's working tree is never touched.
import { execFile } from 'node:child_process';

const run=(repo,args,timeout=20000)=>new Promise((resolve,reject)=>execFile('git',['-C',repo,...args],
  {encoding:'utf8',timeout,maxBuffer:16*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}},
  (error,stdout)=>error?reject(error):resolve(stdout)));
const clip=(value,max=300)=>typeof value==='string'?value.slice(0,max):null;

export function queueReader(repo,{refreshMs=60000,now=Date.now}={}){
  let fetchedAt=0,fetched=false,cache=null,pending=null;
  async function read(){
    let remote=true;
    try{await run(repo,['rev-parse','--verify','--quiet','origin/main']);}catch{remote=false;}
    if(remote&&now()-fetchedAt>=refreshMs){
      fetchedAt=now();
      try{await run(repo,['fetch','--quiet','--no-tags','origin','main']);fetched=true;}catch{fetched=false;}
    }
    const commit=(await run(repo,['rev-parse','--verify',(remote?'origin/main':'HEAD')+'^{commit}'])).trim();
    if(cache?.commit!==commit){
      let queue;
      try{queue=JSON.parse(await run(repo,['show',commit+':coordination/queue.json']));}catch{return null;}
      cache={commit,...await summarize(repo,commit,queue)};
    }
    return {...cache,stale:remote&&!fetched};
  }
  // Concurrent page loads share one read, so only one git fetch runs at a time.
  return ()=>pending??=read().finally(()=>{pending=null;});
}

async function summarize(repo,commit,queue){
  const tasks=Array.isArray(queue.tasks)?queue.tasks:[];
  const counts={};
  for(const t of tasks)counts[t.status]=(counts[t.status]||0)+1;
  const open=tasks.filter(t=>t.status!=='complete').map(t=>{
    const review=t.reviews?.at(-1);
    return {id:clip(t.id,20),title:clip(t.title),status:clip(t.status,30),worker:clip(t.claim?.worker_id,80),since:clip(t.claim?.claimed_at,40),
      review:clip(review?.verdict,40),note:clip(t.history?.at(-1)?.reason,600)};
  });
  // Completed tasks are stubs; read only the newest few archive files for detail.
  const order=t=>Number(String(t.id).slice(2))||0;
  const recent=await Promise.all(tasks.filter(t=>t.status==='complete').sort((a,b)=>order(b)-order(a)).slice(0,10).map(async t=>{
    let full=t;
    if(t.archived&&/^F-[0-9]+$/.test(t.id))try{full=JSON.parse(await run(repo,['show',commit+':coordination/archive/tasks/'+t.id+'.json']));}catch{}
    return {id:clip(t.id,20),title:clip(t.title),commit:clip(full.promotion?.integrated_sha,40),completed:clip(full.history?.at(-1)?.date,40)};
  }));
  return {counts,open,recent};
}
