// Paired trials, fixed base, same verification policy. No automatic promotion.
export async function benchmark(kernel,{tasks,variants,repeats=1}){
  if(!Array.isArray(tasks)||!tasks.length||!Array.isArray(variants)||!variants.length||!Number.isInteger(repeats)||repeats<1||repeats>20)throw Error('Invalid benchmark suite');
  const trials=[];
  // Alternate variant order across repeats to reduce order effects.
  for(let repeat=0;repeat<repeats;repeat++){
    for(const task of tasks){
      for(const variant of (repeat%2?[...variants].reverse():variants)){
        const start=Date.now();
        const {id,done}=kernel.submit({prompt:task.prompt,adapter:variant.adapter,model:variant.model,context:variant.context,timeoutMs:variant.timeoutMs});
        await done;
        const run=kernel.store.get(id);
        const focus=kernel.store.events(id).find(e=>e.kind==='context.focus')?.payload??null;
        trials.push({task:task.id,variant:variant.id,repeat,id,status:run.status,usage:run.usage,ms:Date.now()-start,base:run.spec.base,context:run.spec.context,focus});
      }
    }
  }
  const summary=variants.map(v=>{
    const group=trials.filter(t=>t.variant===v.id);
    const verified=group.filter(t=>t.status==='verified').length;
    const allCost=group.every(t=>typeof t.usage.usd==='number');
    const cost=allCost?group.reduce((s,t)=>s+t.usage.usd,0):null;
    return {variant:v.id,trials:group.length,verified,verifiedRate:verified/group.length,reportedUsd:cost,reportedUsdPerVerified:verified&&cost!==null?cost/verified:null,meanMs:group.reduce((s,t)=>s+t.ms,0)/group.length};
  });
  return {schema:1,base:kernel.project.base,created:new Date().toISOString(),trials,summary};
}
