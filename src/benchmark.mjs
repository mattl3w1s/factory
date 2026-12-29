// Paired trials, fixed base, same verification policy. No automatic promotion.
export function totalTokens(trials){
  const counts=trials.flatMap(t=>['input','output','cacheRead','cacheWrite'].map(k=>t.usage?.[k]));
  return counts.every(n=>typeof n==='number')?counts.reduce((a,b)=>a+b,0):null;
}
export async function benchmark(kernel,{tasks,variants,repeats=1}){
  if(!Array.isArray(tasks)||!tasks.length||!Array.isArray(variants)||!variants.length||!Number.isInteger(repeats)||repeats<1||repeats>20)throw Error('Invalid benchmark suite');
  const trials=[];
  // Alternate variant order across repeats to reduce order effects.
  for(let repeat=0;repeat<repeats;repeat++){
    for(const task of tasks){
      for(const variant of (repeat%2?[...variants].reverse():variants)){
        if(kernel.closing)break;
        const start=Date.now();
        const {id,done}=kernel.submit({prompt:task.prompt,adapter:variant.adapter,model:variant.model,context:variant.context,focusLimit:variant.focusLimit,timeoutMs:variant.timeoutMs});
        await done;
        const run=kernel.store.get(id);
        const events=[];let after=0;
        for(;;){const batch=kernel.store.events(id,after);if(!batch.length)break;events.push(...batch);after=batch.at(-1).seq;}
        const focus=events.find(e=>e.kind==='context.focus')?.payload??null;
        const contextEvents=events.filter(e=>e.kind==='context.tool').map(e=>e.payload);
        const returnedPaths=contextEvents.flatMap(e=>e.returnedPaths||[]);
        const contextMetrics={uniqueReturnedPaths:new Set(returnedPaths).size,repeatedReturnedPaths:returnedPaths.length-new Set(returnedPaths).size,initialProjection:events.find(e=>e.kind==='projection.initial')?.payload??null,calls:contextEvents.length,expansions:contextEvents.filter(e=>e.action==='expand'&&!e.error).length,queryMs:contextEvents.reduce((s,e)=>s+e.ms,0),resultBytes:contextEvents.reduce((s,e)=>s+e.resultBytes,0),promptBytes:events.find(e=>e.kind==='prompt.submitted')?.payload.bytes??null};
        trials.push({task:task.id,variant:variant.id,repeat,id,status:run.status,usage:run.usage,...(run.result?.review?{usageByRole:run.result.usage??null,verdict:run.result.review.verdict}:{}),ms:Date.now()-start,base:run.spec.base,context:run.spec.context,focusLimit:run.spec.focusLimit,focus,contextMetrics});
      }
    }
  }
  const summary=variants.map(v=>{
    const group=trials.filter(t=>t.variant===v.id);
    const verified=group.filter(t=>t.status==='verified').length;
    const allCost=group.every(t=>typeof t.usage.usd==='number');
    const cost=allCost?group.reduce((s,t)=>s+t.usage.usd,0):null;
    // Unknown if any trial lacks any count; never treated as zero.
    const tokens=totalTokens(group);
    return {variant:v.id,trials:group.length,verified,verifiedRate:verified/group.length,reportedUsd:cost,reportedUsdPerVerified:verified&&cost!==null?cost/verified:null,tokens,tokensPerVerified:verified&&tokens!==null?tokens/verified:null,meanMs:group.reduce((s,t)=>s+t.ms,0)/group.length,contextToolCalls:group.reduce((s,t)=>s+t.contextMetrics.calls,0),contextToolResultBytes:group.reduce((s,t)=>s+t.contextMetrics.resultBytes,0)};
  });
  return {schema:1,...(kernel.closing?{aborted:true}:{}),base:kernel.project.base,created:new Date().toISOString(),trials,summary};
}
