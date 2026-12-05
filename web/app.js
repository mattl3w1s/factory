const $=id=>document.getElementById(id);
const token=document.querySelector('meta[name="factory-token"]').content;
let project,runs=[],selected=null,events=[],cursor=0,view='events',loading=false;
const text=(id,value)=>{$(id).textContent=value;};
async function api(path,body){
  const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Factory-Token':token},body:JSON.stringify(body)});
  if(!response.ok){const error=await response.json().catch(()=>({error:response.statusText}));throw Error(error.error||response.statusText);}
  return response.json();
}
const usd=n=>typeof n==='number'?'$'+n.toFixed(4):'Unknown';
const num=n=>typeof n==='number'?n.toLocaleString():'?';
function renderRuns(){
  text('metric-runs',runs.length);
  text('metric-verified',runs.filter(r=>r.status==='verified').length);
  const costs=runs.map(r=>r.usage.usd).filter(n=>typeof n==='number');
  text('metric-cost',costs.length?usd(costs.reduce((a,b)=>a+b,0))+' ('+costs.length+'/'+runs.length+')':'Unknown');
  const totals=['input','output'].map(k=>{const a=runs.map(r=>r.usage[k]).filter(n=>typeof n==='number');return a.length?num(a.reduce((s,n)=>s+n,0)):'?';});
  text('metric-tokens',totals.join(' / '));
  $('runs').replaceChildren();
  for(const r of runs){
    const b=document.createElement('button');b.type='button';b.className='run'+(r.id===selected?' selected':'');
    const status=document.createElement('small');status.className='state '+r.status;status.textContent=r.status.toUpperCase()+' · '+r.spec.adapter;
    const title=document.createElement('span');title.textContent=r.spec.prompt;
    const date=document.createElement('small');date.textContent=new Date(r.created).toLocaleString();
    b.append(status,title,date);b.addEventListener('click',()=>select(r.id));$('runs').append(b);
  }
}
function renderSummary(){
  const r=runs.find(x=>x.id===selected);if(!r)return;
  text('run-title',r.status.toUpperCase()+' · '+r.spec.adapter);
  text('run-meta',r.id+' · '+(r.spec.model||'native default')+' · '+r.spec.context);
  text('summary','Input '+num(r.usage.input)+' · Output '+num(r.usage.output)+' · Cache read '+num(r.usage.cacheRead)+' · Cache write '+num(r.usage.cacheWrite)+' · Reported cost '+usd(r.usage.usd)+(r.result?'\n'+JSON.stringify(r.result,null,2):''));
  $('cancel').disabled=!['queued','running','verifying'].includes(r.status);
}
function appendEvent(e){
  const f=$('filter').value.toLowerCase();
  if(f&&!JSON.stringify(e).toLowerCase().includes(f))return;
  const el=document.createElement('details');el.className='event';
  const summary=document.createElement('summary');const t=document.createElement('time');t.textContent=new Date(e.ts).toLocaleTimeString();
  summary.append(t,document.createTextNode(e.kind+' · #'+e.seq));
  const pre=document.createElement('pre');pre.textContent=JSON.stringify(e.payload,null,2);
  el.append(summary,pre);$('events').append(el);
}
async function refreshEvents(){
  const id=selected;if(!id)return;
  const batch=await api('/api/runs/'+id+'/events?after='+cursor);
  if(id!==selected)return;
  for(const e of batch){if(e.seq<=cursor)continue;cursor=e.seq;events.push(e);if(view==='events')appendEvent(e);}
  if(view==='prompt')renderPrompt();
  if(view==='context')renderContext();
}
function renderPrompt(){
  const r=runs.find(x=>x.id===selected);
  const assembled=events.find(e=>e.kind==='prompt.submitted');
  text('artifact',assembled?.payload.prompt||r?.spec.prompt||'No prompt recorded');
}
function renderContext(){
  const focus=events.find(e=>e.kind==='context.focus')?.payload;
  const calls=events.filter(e=>e.kind==='context.tool').map(e=>e.payload);
  const returnedPaths=calls.flatMap(c=>c.returnedPaths||[]);
  const metrics={uniqueReturnedPaths:new Set(returnedPaths).size,repeatedReturnedPaths:returnedPaths.length-new Set(returnedPaths).size,calls:calls.length,expansions:calls.filter(c=>c.action==='expand'&&!c.error).length,queryMs:calls.reduce((s,c)=>s+c.ms,0),resultBytes:calls.reduce((s,c)=>s+c.resultBytes,0)};
  text('artifact',JSON.stringify({note:'Only Factory context tool calls are counted. Native tool reads are not included.',initialFocus:focus??null,projection:events.filter(e=>e.kind.startsWith('projection.')).map(e=>e.payload),metrics,calls},null,2));
}
async function showView(v){
  view=v;
  document.querySelectorAll('.tab').forEach(b=>b.classList.toggle('active',b.dataset.view===v));
  $('events').hidden=v!=='events';$('event-controls').hidden=v!=='events';$('artifact').hidden=v==='events';
  if(v==='events'){$('events').replaceChildren();events.forEach(appendEvent);return;}
  if(v==='prompt'){renderPrompt();return;}
  if(v==='context'){renderContext();return;}
  const id=selected;if(!id)return text('artifact','Select a run');
  text('artifact','Loading…');
  const r=await fetch('/api/runs/'+id+'/'+v);
  const body=await r.text();if(selected===id&&view===v)text('artifact',r.ok?body:'Artifact not yet available. Select this tab again after the run finishes.');
}
async function select(id){selected=id;cursor=0;events=[];$('events').replaceChildren();renderRuns();renderSummary();await showView('events');await refreshEvents();}
async function refresh(){
  if(loading)return;loading=true;
  try{
    runs=await api('/api/runs');renderRuns();
    if(!selected&&runs.length)await select(runs[0].id);
    else {renderSummary();await refreshEvents();}
  }catch(e){text('notice',e.message);}finally{loading=false;}
}
$('task').addEventListener('submit',async e=>{
  e.preventDefault();text('notice','Submitting…');
  try{
    const result=await api('/api/runs',{prompt:$('prompt').value,adapter:$('adapter').value,model:$('model').value,context:$('context').value,focusLimit:Number($('focus-limit').value),timeoutMs:Number($('timeout').value)*1000});
    text('notice','Run submitted');runs=await api('/api/runs');await select(result.id);
  }catch(e){text('notice',e.message);}
});
$('cancel').addEventListener('click',async()=>{try{await api('/api/runs/'+selected+'/cancel',{});}catch(e){text('notice',e.message);}});
$('filter').addEventListener('input',()=>{$('events').replaceChildren();events.forEach(appendEvent);});
document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',()=>showView(b.dataset.view)));
async function init(){
  try{
    project=await api('/api/project');text('project',project.name+' · pinned '+project.base.slice(0,12));
    text('mode',project.native?'Trusted native mode':'Demo / no native execution');
    text('policy','Checks: '+(project.checks.map(c=>c.id).join(', ')||'none — results will be unverified')+'. Write scope: '+JSON.stringify(project.policy||{})+'. No automatic merge.');
    for(const opt of $('adapter').options)opt.disabled=opt.value==='mock'?!project.demo:!project.native;
    $('adapter').value=project.native?'pi':'mock';
    if(project.demo)$('prompt').value='Change answer.txt to contain 42 followed by a newline.';
    await refresh();setInterval(refresh,1500);
  }catch(e){text('notice',e.message);}
}
init();
