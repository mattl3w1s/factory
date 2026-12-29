const $=id=>document.getElementById(id);
const token=document.querySelector('meta[name="factory-token"]').content;
let project,runs=[],selected=null,events=[],cursor=0,view='events',loading=false,caughtUp=false,summaryShown='',rawOpen=false;
const text=(id,value)=>{$(id).textContent=value;};
async function api(path,body){
  const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Factory-Token':token},body:JSON.stringify(body)});
  if(!response.ok){const error=await response.json().catch(()=>({error:response.statusText}));throw Error(error.error||response.statusText);}
  return response.json();
}
const known=n=>typeof n==='number'&&Number.isFinite(n);
const usd=n=>!known(n)?'Unknown':n>0&&n<0.0001?'<$0.0001':'$'+n.toFixed(4);
const num=n=>known(n)?n.toLocaleString():'Unknown';
const fields=[['input','Input tokens',num],['output','Output tokens',num],['cacheRead','Cache read tokens',num],['cacheWrite','Cache write tokens',num],['usd','Reported cost (not a subscription charge)',usd]];
const active=r=>['queued','running','verifying'].includes(r.status);
// End time of each finished run, from its final status event; null when none was found.
const endTimes=new Map(),endCursors=new Map();
const endEvent=(list,status)=>list.find(e=>e.kind==='run.'+status)?.ts;
function duration(ms){
  if(!known(ms)||ms<0)return 'Unknown';
  if(ms<10000)return (Math.floor(ms/100)/10).toFixed(1)+'s';
  const s=Math.floor(ms/1000),m=Math.floor(s/60),h=Math.floor(m/60);
  return (h?h+'h ':'')+(m?m%60+'m ':'')+s%60+'s';
}
function runTime(r){
  if(active(r))return ['Elapsed',duration(Date.now()-Date.parse(r.created))];
  // run.interrupted is written when the server next starts, not when the run stopped.
  if(r.status==='interrupted')return ['Duration','Unknown'];
  return ['Duration',endTimes.has(r.id)?duration(Date.parse(endTimes.get(r.id))-Date.parse(r.created)):'Checking…'];
}
// Runs have no end time of their own, so read their events: a few pages per refresh, newest first.
async function loadEndTimes(){
  let found=false;
  for(let requests=0;requests<5;requests++){
    const r=runs.find(x=>x.id!==selected&&!active(x)&&x.status!=='interrupted'&&!endTimes.has(x.id));
    if(!r)break;
    let batch=[];
    try{batch=await api('/api/runs/'+r.id+'/events?after='+(endCursors.get(r.id)||0));}catch{}
    const end=endEvent(batch,r.status);
    if(end||batch.length<500){endTimes.set(r.id,end??null);found=true;}
    else endCursors.set(r.id,batch.at(-1).seq);
  }
  return found;
}
function row(cells){
  const tr=document.createElement('tr');
  for(const value of cells){const td=document.createElement('td');td.textContent=value;tr.append(td);}
  return tr;
}
function aggregateCoverage([key,label,format]){
  const reported=runs.filter(r=>known(r.usage[key]));
  if(!runs.length)return [label,'—','No runs'];
  if(!reported.length)return [label,'Unknown','Unknown · 0 of '+runs.length+' runs reported'];
  const running=reported.filter(active).length;
  const count=reported.length+' of '+runs.length;
  // A run total cannot show gaps inside the run, so never call cross-run coverage complete.
  const state=reported.length===runs.length&&!running?'Reported by all runs ('+count+')':'Partial · '+count+' runs reported'+(running?', '+running+' still in progress':'');
  return [label,format(reported.reduce((s,r)=>s+r.usage[key],0)),state];
}
function runCoverage(r,[key,label,format]){
  const value=r.usage[key];
  if(!known(value))return [label,'Unknown','Unknown'];
  if(active(r))return [label,format(value),'Partial · run in progress'];
  if(!caughtUp)return [label,format(value),'Checking usage reports…'];
  if(reviewState(r).unfinished)return [label,format(value),'Partial · review did not finish'];
  const reports=events.filter(e=>(e.kind==='usage'||e.kind==='review.usage')&&e.payload.kind==='delta');
  const having=reports.filter(e=>known(e.payload[key])).length;
  return [label,format(value),having<reports.length?'Partial · '+having+' of '+reports.length+' usage reports':'Known'];
}
// Provider events are untrusted: take short strings only and render them as text.
function reportedModels(){
  const names=new Set();
  for(const e of events){
    if(e.kind!=='provider.stdout')continue;
    const p=e.payload,m=p?.type==='system'&&p.subtype==='init'?p:p?.type==='message_end'&&p.message?.role==='assistant'?p.message:null;
    if(typeof m?.model==='string'&&m.model)names.add(((typeof m.provider==='string'&&m.provider?m.provider+'/':'')+m.model).slice(0,160));
  }
  return [...names].slice(0,8).join(', ')||(caughtUp?'Not reported':'Not reported yet');
}
// Same definitions as docs/tools/run-efficiency.mjs, from the loaded events only.
const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const count=v=>known(v)&&v>=0?v:null;
const toolName=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,80}$/.test(v)?v:'unrecognized';
function observed(adapter,list=events){
  const calls=new Map(),usage=[];let anonymous=0,complete=false,turns=null,turnEnds=0,messages=0;
  // Keyed by provider call ID so repeated or split events are not counted twice.
  const call=(id,name)=>calls.set(typeof id==='string'&&id?id:Symbol(anonymous++),name);
  for(const e of list){
    const p=isObject(e.payload)?e.payload:{};
    if(e.kind==='usage'){usage.push(p);continue;}
    if(e.kind!=='provider.stdout')continue;
    if(adapter==='claude'){
      if(p.type==='assistant'&&Array.isArray(p.message?.content))for(const c of p.message.content)if(c?.type==='tool_use')call(c.id,toolName(c.name));
      if(p.type==='result'){complete=true;turns=count(p.num_turns);}
    }else if(adapter==='pi'){
      if(p.type==='tool_execution_start')call(p.toolCallId,toolName(p.toolName));
      if(p.type==='message_end'&&p.message?.role==='assistant')messages++;
      if(p.type==='turn_end')turns=++turnEnds;
      // A retry or follow-up can continue after agent_end.
      if(p.type==='agent_start')complete=false;
      if(p.type==='agent_settled')complete=true;
    }else if(adapter==='cursor'){
      if(p.type==='tool_call'&&isObject(p.tool_call)){const key=Object.keys(p.tool_call)[0];call(p.call_id,toolName(key==='function'?p.tool_call[key]?.name:key));}
      if(p.type==='result')complete=true;
    }
  }
  return {calls:[...calls.values()],complete,turns,messages,usage};
}
function efficiency(r){
  const adapter=r.spec.adapter,seen=observed(adapter),running=active(r);
  const gap=running?'run in progress':seen.complete?'':'event stream incomplete';
  const missing=!caughtUp?'Checking events…':running?'Unknown · run in progress':'Unknown';
  let turns=missing,tools=missing,share=missing;
  if(caughtUp&&seen.turns!==null)turns=num(seen.turns)+(gap&&' · partial, '+gap);
  // No calls in an unfinished stream is unknown, not zero.
  if(caughtUp&&(seen.calls.length||seen.complete)){
    const names=new Map();
    for(const name of seen.calls)names.set(name,(names.get(name)||0)+1);
    tools=([...names].sort(([a],[b])=>a<b?-1:1).map(([name,n])=>name+' × '+num(n)).join(', ')||'None observed')+(gap&&' · partial, '+gap);
  }
  // Turns and tool calls are the solver's, so the cache share leaves the reviewer out too.
  const used=isObject(r.result?.usage?.solver)?r.result.usage.solver:r.usage;
  const input=count(used.input),read=count(used.cacheRead),write=count(used.cacheWrite);
  const total=input===null||read===null||write===null?0:input+read+write;
  if(caughtUp&&total>0&&(adapter==='claude'||adapter==='pi')){
    // Pi usage is summed per message, so one unreported message makes it partial.
    const gaps=adapter==='pi'&&(seen.usage.length<seen.messages||seen.usage.some(u=>['input','output','cacheRead','cacheWrite'].some(k=>count(u[k])===null)));
    const why=gap||(gaps||count(used.output)===null?'usage reports incomplete':'');
    share=Math.round(read/total*10000)/100+'% of input + cache tokens'+(why&&' · partial, '+why);
  }
  return [['Turns',turns],['Tool calls',tools],['Cache-read share',share]];
}
function verification(r){
  const checks=Array.isArray(r.result?.checks)?r.result.checks:[];
  const detail=checks.length?' · '+checks.filter(c=>c.passed).length+' of '+checks.length+' checks passed ('+checks.map(c=>c.id+': '+(c.passed?'passed':'failed')).join(', ')+')':'';
  const states={queued:'Pending',running:'Pending',verifying:'In progress',verified:'Verified',rejected:'Not verified · rejected by review',unreviewed:'Not verified · unreviewed',failed:'Failed',unverified:'Unverified · no checks configured',no_change:'Not run · no code changes',cancelled:'Not completed · cancelled'};
  const reviewing=r.status==='verifying'&&reviewState(r).running?' · review in progress':'';
  return (states[r.status]||'Unknown')+reviewing+detail+(r.result?.error?' · '+r.result.error:'');
}
// The review of the selected run. Reviewer text is untrusted and only ever rendered as text.
function reviewState(r,list=events){
  const found=isObject(r.result?.review)?r.result.review:list.find(e=>e.kind==='review.result'&&isObject(e.payload))?.payload;
  if(found){
    const reason=typeof found.reason==='string'?short(found.reason,2000):'';
    const label=found.verdict==='approve'?'Approved':found.verdict==='changes_required'?'Changes required':found.verdict===null?'Not reviewed · no verdict':'Unknown';
    return {data:found,label,reason,running:false,unfinished:false};
  }
  if(list.some(e=>e.kind==='review.start')){
    const running=active(r);
    return {data:null,label:running?'Review in progress':'Not reviewed · review did not finish',reason:'',running,unfinished:!running};
  }
  const label=active(r)?'Not reviewed yet':r.status==='interrupted'&&!caughtUp?'Checking events…':'Not reviewed';
  return {data:null,label,reason:'',running:false,unfinished:false};
}
function reviewSection(r){
  const state=reviewState(r),data=state.data;
  const start=events.find(e=>e.kind==='review.start'&&isObject(e.payload))?.payload;
  if(!data&&!start)return null;
  const from=data??start;
  const name=v=>typeof v==='string'&&v?short(v,160):'Unknown';
  const section=element('section','review');
  section.append(element('h3','','Independent review'),definitions([['Verdict',state.label],...(state.reason?[['Reason',state.reason]]:[]),['Reviewer',name(from.adapter)],['Reviewer model',name(from.model)]]));
  if(!data){
    section.append(element('p','',state.running?'Verdict, findings and reviewer usage are recorded when the review ends.':'No verdict, findings or reviewer usage was recorded.'));
    return section;
  }
  const findings=Array.isArray(data.findings)?data.findings:null;
  if(findings?.length){
    const list=element('ul');
    for(const finding of findings.slice(0,50))list.append(element('li','',short(finding,2000)));
    section.append(element('h4','','Findings'),list);
  }else if(data.verdict!==null)section.append(element('p','',findings?'No findings recorded.':'Findings unknown.'));
  const usage=r.result?.usage??data.usage;
  if(!isObject(usage)){section.append(element('p','','No separate reviewer usage recorded.'));return section;}
  const part=(role,key)=>known(usage[role]?.[key])?usage[role][key]:null;
  const table=element('table'),head=element('thead'),body=element('tbody');
  head.append(row(['Telemetry','Solver','Reviewer','Total']));
  body.append(...fields.map(([key,label,format])=>{
    const solver=part('solver',key),reviewer=part('reviewer',key),total=part('total',key);
    // Both parts without a total means the reviewer session ended early.
    const partial=total===null&&solver!==null&&reviewer!==null?' · partial':'';
    return row([label,format(solver),format(reviewer)+partial,format(total)]);
  }));
  table.append(head,body);
  const wrap=element('div','tablewrap');wrap.append(table);
  section.append(wrap);
  return section;
}
function candidate(r){
  const patch=events.find(e=>e.kind==='candidate.patch')?.payload;
  if(patch?.bytes>0||r.result?.sha256){
    const paths=patch?.paths||r.result?.paths||[];
    return 'Patch available'+(paths.length?' · '+paths.join(', '):'')+(r.status==='verified'?'':' · not verified');
  }
  if(active(r))return 'Not produced yet';
  return caughtUp||r.status==='no_change'?'No patch recorded':'Checking events…';
}
// Why a run failed. Check results and output are untrusted text.
const OUTPUT_LINES=20;
const short=(v,max=300)=>typeof v!=='string'?'Unknown':v.length>max?v.slice(0,max)+' … shortened':v;
function failure(r){
  if(r.status!=='failed')return null;
  const payloads=kind=>events.filter(e=>e.kind===kind&&isObject(e.payload)).map(e=>e.payload);
  const error=r.result?.error;
  let checks=(Array.isArray(r.result?.checks)?r.result.checks:[]).filter(isObject),phase='';
  const recorded=checks.length>0;
  if(!recorded){
    // Reruns repeat results. As in the kernel, the first attempt is the check's result.
    const firstFailures=results=>results.filter((c,i)=>results.findIndex(o=>o.id===c.id)===i&&results.some(o=>o.id===c.id&&o.passed!==true));
    checks=firstFailures(payloads('check.result'));
    // The baseline run precedes the solver. A base:"fail" check is meant to fail there, and the frozen
    // contract does not say which checks those are, so only the check the run error names is at fault.
    const rejected=typeof error==='string'&&/^(?:Fail-to-pass check did not fail consistently on the base for a test reason|Baseline check did not pass with a test list): (.*)$/s.exec(error);
    if(!checks.length&&rejected){
      // A fail-to-pass check can be rejected for passing, so do not filter on passed.
      const named=payloads('baseline.check.result').find(c=>c.id===rejected[1]);
      if(named){checks=[named];phase='baseline.';}
    }
  }
  const failed=recorded?checks.filter(c=>c.passed!==true):checks;
  const pending=!recorded&&!caughtUp;
  return {
    error:typeof error==='string'?short(error,2000):'',pending,
    checks:pending?[]:failed.map(c=>{
      const inventory=phase?undefined:payloads('check.inventory').find(p=>p.id===c.id);
      const missing=count(inventory?.missing);
      const attempts=payloads(phase+'check.result').filter(p=>p.id===c.id);
      return {
        name:short(c.id)+(phase?' · baseline run, before the solver':''),
        // The kernel marks only infrastructure failures; any other failed check is a test failure.
        category:c.category===undefined?'Test':c.category==='infrastructure'?'Infrastructure':short(c.category),
        error:typeof c.error==='string'?short(c.error,2000):'',
        attempts:attempts.length>1?attempts.map((a,i)=>(i+1)+': '+(a.passed===true?'passed':a.category==='infrastructure'?'failed (infrastructure)':'failed')).join(', '):'',
        image:typeof c.image==='string'&&c.image?short(c.image):'Not reported',
        missing:missing===null?(caughtUp?'Not reported':'Checking events…'):num(missing),
        examples:missing!==null&&Array.isArray(inventory.examples)?inventory.examples.slice(0,10).map(x=>short(x)):[],
        output:payloads(phase+'check.output').filter(p=>p.id===c.id).slice(-OUTPUT_LINES).map(p=>short(p.line,LINE_CHARS))
      };
    })
  };
}
function definitions(pairs){
  const list=element('dl');
  for(const [name,value] of pairs)list.append(element('dt','',name),element('dd','',value));
  return list;
}
function failureSection(why){
  const section=element('section','failure');
  section.append(element('h3','','Why this run failed'));
  if(why.error)section.append(element('p','','Run error: '+why.error));
  if(!why.checks.length)section.append(element('p','',why.pending?'Checking events…':'No failed check was recorded, so the failure category is unknown.'));
  for(const c of why.checks){
    section.append(element('h4','',c.name),definitions([['Category',c.category],...(c.attempts?[['Attempts',c.attempts]]:[]),...(c.error?[['Check error',c.error]]:[]),['Image ID',c.image],['Baseline tests missing',c.missing]]));
    if(c.examples.length){
      const list=element('ul');
      for(const name of c.examples)list.append(element('li','',name));
      section.append(element('p','','Missing test examples'),list);
    }
    if(c.output.length)section.append(element('p','',caughtUp?'Last check output lines':'Latest check output lines loaded so far'),element('pre','',c.output.join('\n')));
    else section.append(element('p','',caughtUp?'No check output recorded.':'Checking events…'));
  }
  return section;
}
// Desktop notifications for runs this page saw active and then finished. Permission is the opt-in.
const FINISHED=['verified','rejected','unreviewed','failed','unverified','no_change','cancelled','interrupted'];
const watching=new Set(),announced=new Set();
let notifyBroken=false;
function renderNotify(){
  const button=$('notify'),permission=window.Notification?.permission;
  button.hidden=notifyBroken||!['default','granted','denied'].includes(permission);
  button.disabled=permission!=='default';
  button.textContent=permission==='granted'?'Notifications on':permission==='denied'?'Notifications blocked by browser':'Notify me when runs finish';
}
function notifyFinished(){
  for(const r of runs){
    if(active(r)){watching.add(r.id);continue;}
    // An unrecognized status is not known to be finished.
    if(!FINISHED.includes(r.status)||!watching.delete(r.id)||announced.has(r.id))continue;
    announced.add(r.id);
    if(window.Notification?.permission!=='granted')continue;
    // The tag lets the browser merge the same run reported by several tabs. No prompt text.
    try{new Notification('Factory run finished',{body:'Status: '+r.status.replaceAll('_',' ')+' · run '+r.id,tag:r.id});}
    // Some browsers expose Notification but refuse to construct it from a page.
    catch{notifyBroken=true;}
  }
  renderNotify();
}
// What the run list and coverage table currently show, so that a poll does not rebuild them unchanged.
let runsShown='',coverageShown='',runDates=[];
function loadFailed(){
  runsShown=coverageShown='';
  $('runs').textContent='Could not load runs.';
  $('coverage').replaceChildren(row(['Usage','Unknown','Could not load']));
}
function renderRuns(){
  notifyFinished();
  renderCompareChoices();
  text('metric-runs',runs.length);
  text('metric-verified',runs.filter(r=>r.status==='verified').length);
  text('metric-failed',runs.filter(r=>r.status==='failed').length);
  text('metric-active',runs.filter(active).length);
  const coverage=fields.map(aggregateCoverage),coverageNow=JSON.stringify(coverage);
  if(coverageNow!==coverageShown){coverageShown=coverageNow;$('coverage').replaceChildren(...coverage.map(row));}
  const dates=runs.map(r=>{const [label,time]=runTime(r);return new Date(r.created).toLocaleString()+' · '+label.toLowerCase()+' '+time;});
  const signature=JSON.stringify([selected,runs.map(r=>[r.id,r.status,r.spec.adapter,r.spec.prompt])]);
  // Elapsed times change on every poll, so update them in place instead of rebuilding.
  if(signature===runsShown){runDates.forEach((el,i)=>{if(el.textContent!==dates[i])el.textContent=dates[i];});return;}
  runsShown=signature;
  $('runs').replaceChildren();
  if(!runs.length){const empty=document.createElement('p');empty.textContent='No runs yet. Submit a task above.';$('runs').append(empty);}
  runDates=runs.map((r,i)=>{
    const b=document.createElement('button');b.type='button';b.className='run'+(r.id===selected?' selected':'');
    const status=document.createElement('small');status.className='state '+r.status;status.textContent=r.status.toUpperCase()+' · '+r.spec.adapter+(r.status==='verified'&&r.result?.review?.verdict!=='approve'?' · not reviewed':'');
    const title=document.createElement('span');title.textContent=r.spec.prompt;
    const date=element('small','',dates[i]);
    b.append(status,title,date);b.addEventListener('click',()=>select(r.id));$('runs').append(b);
    return date;
  });
}
function renderSummary(){
  const r=runs.find(x=>x.id===selected);if(!r)return;
  text('run-title',r.status.toUpperCase()+' · '+r.spec.adapter);
  text('run-meta',r.id+' · '+r.spec.context+' context');
  $('cancel').disabled=!active(r);$('again').disabled=false;
  const facts=[['Status',r.status],['Solver route',r.spec.adapter],['Requested model',r.spec.model||'Native default'],['Reported model',reportedModels()],['Verification',verification(r)],['Review',reviewState(r).label],['Candidate',candidate(r)],...efficiency(r)];
  const usage=fields.map(f=>runCoverage(r,f));
  const raw=r.result?JSON.stringify(r.result,null,2):'';
  const why=failure(r),review=reviewSection(r);
  // Rebuild only on change so polling does not reset selection or the open result.
  const signature=JSON.stringify([r.id,facts,usage,raw,why,review?.textContent,caughtUp]);
  const [timeLabel,time]=runTime(r);
  // The clock changes on every poll, so update it in place instead of rebuilding.
  if(signature===summaryShown){text('time-label',timeLabel);text('time',time);return;}
  summaryShown=signature;
  const list=definitions(facts);
  const clockName=element('dt','',timeLabel),clock=element('dd','',time);clockName.id='time-label';clock.id='time';
  list.children[1].after(clockName,clock);
  const table=document.createElement('table');const body=document.createElement('tbody');
  body.append(...usage.map(row));table.append(body);
  const wrap=document.createElement('div');wrap.className='tablewrap';wrap.append(table);
  $('summary').replaceChildren(...(why?[failureSection(why)]:[]),list,wrap,...(review?[review]:[]));
  if(raw){
    const details=document.createElement('details');details.open=rawOpen;
    const title=document.createElement('summary');title.textContent='Raw result';
    const pre=document.createElement('pre');pre.textContent=raw;
    details.append(title,pre);details.addEventListener('toggle',()=>{rawOpen=details.open;});
    $('summary').append(details);
  }
}
// Only the newest matching events are in the page; earlier ones are added on request.
const EVENT_PAGE=200;
let eventLimit=EVENT_PAGE,matches=[];
function eventRow(e){
  const el=element('details','event'),summary=element('summary');
  summary.append(element('time','',new Date(e.ts).toLocaleTimeString()),document.createTextNode(e.kind+' · #'+e.seq));
  el.append(summary);
  // Payloads are formatted only when opened.
  let built=false;
  el.addEventListener('toggle',()=>{if(el.open&&!built){built=true;el.append(element('pre','',JSON.stringify(e.payload,null,2)));}});
  return el;
}
function olderState(){
  const left=matches.length-$('event-rows').children.length;
  $('older').hidden=!left;text('older','Show earlier events ('+num(left)+' left)');
}
function appendEvents(list){
  const f=$('filter').value.toLowerCase();
  const added=f?list.filter(e=>JSON.stringify(e).toLowerCase().includes(f)):list;
  const rows=$('event-rows');
  for(const e of added)matches.push(e);
  rows.append(...added.slice(-eventLimit).map(eventRow));
  while(rows.children.length>eventLimit)rows.firstChild.remove();
  olderState();
}
function resetEvents(){matches=[];$('event-rows').replaceChildren();appendEvents(events);}
function showOlder(){
  const rows=$('event-rows'),end=matches.length-rows.children.length;
  eventLimit+=EVENT_PAGE;
  rows.prepend(...matches.slice(Math.max(0,end-EVENT_PAGE),end).map(eventRow));
  olderState();
}
async function refreshEvents(){
  const id=selected;if(!id)return;
  const unfinished=()=>runs.some(r=>r.id===id&&active(r));
  const wasUnfinished=unfinished();
  let batch,added=false;
  // The events endpoint returns at most 500 rows per request. Read on while pages are full,
  // with a limit so that a fast-writing run cannot hold this call open.
  for(let pages=0;pages<20;pages++){
    batch=await api('/api/runs/'+id+'/events?after='+cursor);
    if(id!==selected)return;
    const fresh=[];
    for(const e of batch){if(e.seq<=cursor)continue;cursor=e.seq;events.push(e);fresh.push(e);}
    if(fresh.length){added=true;if(view==='events')appendEvents(fresh);}
    if(batch.length<500)break;
  }
  // If the run finished while this request was in flight, its last events may be missing.
  caughtUp=batch.length<500&&(!wasUnfinished||unfinished());
  const r=runs.find(x=>x.id===id);
  if(r&&!active(r)){const end=endEvent(events,r.status);if(end||caughtUp)endTimes.set(id,end??null);}
  renderSummary();
  // These views depend only on the events, so leave them alone when there are none new.
  if(added&&view==='prompt')renderPrompt();
  if(added&&view==='context')renderContext();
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
// The patch is untrusted text. Lines are built on demand, in pages, so a large patch does not freeze the page.
const PAGE_LINES=500,PAGE_FILES=200,PAGE_CHARS=100000,LINE_CHARS=2000;
function parsePatch(patch){
  const files=[];let file=null,hunk=false;
  const lines=patch.split('\n');if(lines.at(-1)==='')lines.pop();
  for(const line of lines){
    if(line.startsWith('diff --git ')){
      // Renames are disabled, so both names match; git quotes unusual ones.
      const names=line.slice(11),half=names.slice(0,(names.length-1)/2);
      file={path:half.startsWith('"')?'"'+half.slice(3):half.slice(2),lines:[line],start:0,added:0,removed:0,binary:false,change:''};
      files.push(file);hunk=false;continue;
    }
    if(!file)continue;
    file.lines.push(line);
    if(line.startsWith('@@')){if(!file.start)file.start=file.lines.length-1;hunk=true;}
    else if(hunk){if(line[0]==='+')file.added++;else if(line[0]==='-')file.removed++;}
    else if(line.startsWith('new file mode '))file.change='new file';
    else if(line.startsWith('deleted file mode '))file.change='deleted';
    else if(line.startsWith('new mode '))file.change='mode changed';
    else if(line==='GIT binary patch'||line.startsWith('Binary files '))file.binary=true;
  }
  return joinTypeChanges(files);
}
// Git writes a type change (file to symlink) as a delete and an add of one path; numstat counts it once.
function joinTypeChanges(files){
  const joined=[];
  for(const f of files){
    const prev=joined.at(-1);
    if(prev?.path!==f.path||prev.change!=='deleted'||f.change!=='new file'){joined.push(f);continue;}
    if(!prev.start&&f.start)prev.start=prev.lines.length+f.start;
    prev.lines=prev.lines.concat(f.lines);
    prev.added+=f.added;prev.removed+=f.removed;prev.binary||=f.binary;prev.change='type changed';
  }
  return joined;
}
function element(tag,className,content){
  const el=document.createElement(tag);
  if(className)el.className=className;
  if(content!==undefined)el.textContent=content;
  return el;
}
// Appends one page now and the next on each request.
function paged(parent,total,append,label){
  let shown=0;
  const more=element('button','secondary more');more.type='button';
  const next=()=>{shown=append(shown);if(shown<total){more.textContent=label(total-shown);parent.append(more);}else more.remove();};
  more.addEventListener('click',next);next();
}
function fileCounts(f){
  const counts=element('span','counts');
  if(f.binary)counts.append('binary · line counts unknown');
  else counts.append(element('span','add','+'+num(f.added)),' ',element('span','del','−'+num(f.removed)));
  if(f.change)counts.append(' · '+f.change);
  return counts;
}
function fileBody(f,parent){
  // A binary payload is unreadable here; the raw patch still has it.
  if(f.binary){parent.append(element('p','','Binary content is shown only in the raw patch.'));return;}
  const code=element('div','code');parent.append(code);
  const first=f.start||1;
  // A joined type change has a second header, which is not a removed or added line.
  let hunk=!!f.start;
  paged(parent,f.lines.length-first,shown=>{
    const end=Math.min(f.lines.length-first,shown+PAGE_LINES),part=document.createDocumentFragment();
    for(const line of f.lines.slice(first+shown,first+end)){
      if(line.startsWith('diff --git '))hunk=false;else if(line.startsWith('@@'))hunk=!!f.start;
      const kind=!hunk?'':line.startsWith('@@')?'hunk':line[0]==='+'?'add':line[0]==='-'?'del':'';
      const long=line.length>LINE_CHARS;
      part.append(element('span',kind,long?line.slice(0,LINE_CHARS)+' … line shortened, see the raw patch':line||' '));
    }
    code.append(part);return end;
  },left=>'Show more lines ('+num(left)+' left)');
}
function patchFile(f,open){
  const details=element('details','file'),summary=element('summary');
  summary.append(element('span','path',f.path),fileCounts(f));details.append(summary);
  let built=false;
  const build=()=>{if(details.open&&!built){built=true;fileBody(f,details);}};
  details.addEventListener('toggle',build);details.open=open;build();
  return details;
}
function rawPatch(patch,parent){
  const pre=element('pre');parent.append(pre);
  paged(parent,patch.length,shown=>{
    let end=Math.min(patch.length,shown+PAGE_CHARS);
    // Do not split a surrogate pair between pages.
    const last=patch.charCodeAt(end-1);if(end<patch.length&&last>=0xd800&&last<0xdc00)end++;
    pre.append(patch.slice(shown,end));return end;
  },left=>'Show more of the raw patch ('+num(left)+' characters left)');
}
function renderPatch(patch,url){
  const files=parsePatch(patch),bar=element('div','patchbar'),body=element('div');
  const toggle=element('button','secondary','Raw patch');toggle.type='button';
  const link=element('a','','Open raw file');link.href=url;link.target='_blank';link.rel='noopener';
  const sum=list=>list.reduce((s,f)=>({added:s.added+f.added,removed:s.removed+f.removed}),{added:0,removed:0});
  const textFiles=files.filter(f=>!f.binary),binary=files.length-textFiles.length,total=sum(textFiles);
  const label=!files.length?'No file sections recognized':num(files.length)+(files.length===1?' file':' files')+
    (textFiles.length?' · +'+num(total.added)+' −'+num(total.removed):'')+(binary?' · '+num(binary)+' binary, line counts unknown':'');
  bar.append(element('span','',label),toggle,link);
  const grouped=element('div'),raw=element('div');
  // Open files while they fit, together, in one page of lines.
  let budget=PAGE_LINES;
  paged(grouped,files.length,shown=>{
    const end=Math.min(files.length,shown+PAGE_FILES);
    for(const f of files.slice(shown,end)){
      const fits=f.lines.length<=budget;if(fits)budget-=f.lines.length;
      grouped.append(patchFile(f,fits||files.length===1));
    }
    return end;
  },left=>'Show more files ('+num(left)+' left)');
  const show=asRaw=>{
    if(asRaw&&!raw.firstChild)rawPatch(patch,raw);
    body.replaceChildren(asRaw?raw:grouped);
    toggle.textContent=asRaw?'Grouped by file':'Raw patch';
  };
  toggle.addEventListener('click',()=>show(body.firstChild!==raw));
  show(!files.length);toggle.hidden=!files.length;
  $('patch').replaceChildren(bar,body);
}
async function showView(v){
  view=v;
  document.querySelectorAll('.tab').forEach(b=>b.classList.toggle('active',b.dataset.view===v));
  $('events').hidden=v!=='events';$('event-controls').hidden=v!=='events';$('artifact').hidden=v==='events';$('patch').hidden=true;$('patch').replaceChildren();
  if(v==='events'){resetEvents();return;}
  if(v==='prompt'){renderPrompt();return;}
  if(v==='context'){renderContext();return;}
  const id=selected;if(!id)return text('artifact','Select a run');
  text('artifact','Loading…');
  const url='/api/runs/'+id+'/'+v;
  const r=await fetch(url);
  const body=await r.text();
  if(selected!==id||view!==v)return;
  if(r.ok&&v==='patch'&&body){$('artifact').hidden=true;$('patch').hidden=false;renderPatch(body,url);return;}
  text('artifact',r.ok?body||'The patch is empty.':'Artifact not yet available. Select this tab again after the run finishes.');
}
async function select(id){selected=id;cursor=0;events=[];caughtUp=false;rawOpen=false;eventLimit=EVENT_PAGE;matches=[];$('event-rows').replaceChildren();olderState();renderRuns();renderSummary();await showView('events');await refreshEvents();}
// Compare two runs. Values are a snapshot taken when Compare is pressed.
let choicesShown='',comparison=0;
function renderCompareChoices(){
  const choices=runs.map(r=>[r.id,r.status.toUpperCase()+' · '+r.spec.adapter+' · '+new Date(r.created).toLocaleString()+' · '+r.spec.prompt.slice(0,60)]);
  // Rebuild only on change so polling does not close an open list.
  const signature=JSON.stringify(choices);
  if(signature===choicesShown)return;
  choicesShown=signature;
  for(const id of ['compare-a','compare-b']){
    const kept=$(id).value;
    $(id).replaceChildren(...[['','Choose a run'],...choices].map(([value,label])=>{const o=element('option','',label);o.value=value;return o;}));
    $(id).value=runs.some(r=>r.id===kept)?kept:'';
  }
}
async function allEvents(id){
  const list=[];let after=0;
  for(;;){
    const batch=await api('/api/runs/'+id+'/events?after='+after);
    list.push(...batch);
    if(batch.length<500)return list;
    after=batch.at(-1).seq;
  }
}
// A difference too small to show has no direction.
const signed=(n,format)=>{const size=format(Math.abs(n));return (size===format(0)?'±':n>0?'+':'−')+size;};
// A value is {shown, raw, partial}. raw is null when unknown; partial is the reason, or ''.
const measured=(raw,format,partial='')=>raw===null?{shown:'Unknown',raw,partial:''}:{shown:format(raw)+(partial&&' · partial, '+partial),raw,partial};
function numberDifference(a,b,format){
  if(a.raw===null||b.raw===null)return 'Unknown';
  return 'B − A: '+signed(b.raw-a.raw,format)+(a.partial||b.partial?' · partial, compares incomplete values':'');
}
function compareFacts(r,list){
  const running=active(r),seen=observed(r.spec.adapter,list);
  // The mock solver has no provider stream to complete.
  const gap=running?'run in progress':seen.complete||r.spec.adapter==='mock'?'':'event stream incomplete';
  const end=running?null:endEvent(list,r.status);
  const ms=running?Date.now()-Date.parse(r.created):r.status!=='interrupted'&&end?Date.parse(end)-Date.parse(r.created):null;
  const time=measured(known(ms)&&ms>=0?ms:null,duration,running?'still running':'');
  const names=new Map();
  for(const name of seen.calls)names.set(name,(names.get(name)||0)+1);
  // No calls in an unfinished stream is unknown, not zero.
  const toolsKnown=seen.calls.length>0||seen.complete;
  const tools=measured(toolsKnown?seen.calls.length:null,num,running?'run in progress':seen.complete?'':'event stream incomplete');
  tools.names=names;
  if(names.size)tools.shown+=' ('+[...names].sort(([a],[b])=>a<b?-1:1).map(([name,n])=>name+' × '+num(n)).join(', ')+')';
  const patch=list.find(e=>e.kind==='candidate.patch')?.payload;
  const recorded=Array.isArray(r.result?.paths)?r.result.paths:Array.isArray(patch?.paths)?patch.paths:null;
  const paths=recorded??(r.status==='no_change'?[]:null);
  const files={paths,sha:r.result?.sha256??patch?.sha256??null,shown:paths===null?(running?'Unknown · not produced yet':'Unknown'):num(paths.length)+(paths.length?' · '+paths.join(', '):'')};
  const final=Array.isArray(r.result?.checks)?r.result.checks.filter(isObject):null;
  const results=new Map();
  // Reruns repeat results. As in the kernel, the first attempt is the check's result.
  for(const c of final??list.filter(e=>e.kind==='check.result'&&isObject(e.payload)).map(e=>e.payload))
    if(!results.has(c.id))results.set(c.id,c.passed===true?'passed':c.category==='infrastructure'?'failed (infrastructure)':'failed');
  const listed=[...results].map(([id,state])=>short(id)+': '+state).join(', ');
  const checks={results,complete:final!==null,shown:final!==null?listed||'None configured':listed?listed+' · partial, no final check list':r.status==='no_change'?'Not run · no code changes':running?'Unknown · run in progress':'Unknown'};
  const usage=fields.map(([key,,format])=>{
    const reports=[...seen.usage,...list.filter(e=>e.kind==='review.usage'&&isObject(e.payload)).map(e=>e.payload)].filter(u=>u.kind==='delta');
    const having=reports.filter(u=>known(u[key])).length;
    // Pi usage is summed per message, so one unreported message makes it partial.
    const why=gap||(reviewState(r,list).unfinished?'review did not finish':'')||(having<reports.length?having+' of '+reports.length+' usage reports':r.spec.adapter==='pi'&&seen.usage.length<seen.messages?'usage reports incomplete':'');
    return measured(known(r.usage[key])?r.usage[key]:null,format,why);
  });
  return {status:r.status,solver:r.spec.adapter+' · '+(r.spec.model||'native default'),time,tools,files,checks,usage};
}
function toolDifference(a,b){
  const total=numberDifference(a,b,num);
  if(a.raw===null||b.raw===null)return total;
  const changed=[...new Set([...a.names.keys(),...b.names.keys()])].sort().map(name=>[name,(b.names.get(name)||0)-(a.names.get(name)||0)]).filter(([,n])=>n);
  return total+(changed.length?' · by tool: '+changed.map(([name,n])=>name+' '+signed(n,num)).join(', '):'');
}
function fileDifference(a,b){
  if(a.paths===null||b.paths===null)return 'Unknown';
  const onlyA=a.paths.filter(p=>!b.paths.includes(p)),onlyB=b.paths.filter(p=>!a.paths.includes(p));
  const parts=[onlyA.length&&'Only in A: '+onlyA.join(', '),onlyB.length&&'Only in B: '+onlyB.join(', ')].filter(Boolean);
  if(!parts.length)parts.push('Same file paths');
  if(a.paths.length&&b.paths.length)parts.push(a.sha===null||b.sha===null?'whether the patches match is unknown':a.sha===b.sha?'identical patches':'patch contents differ');
  return parts.join(' · ');
}
function checkDifference(a,b){
  const ids=[...new Set([...a.results.keys(),...b.results.keys()])];
  const changed=ids.filter(id=>a.results.get(id)!==b.results.get(id)).map(id=>short(id)+': A '+(a.results.get(id)??'not recorded')+', B '+(b.results.get(id)??'not recorded'));
  if(!a.complete||!b.complete)return 'Unknown · a check list is missing or partial'+(changed.length?' · '+changed.join('; '):'');
  return changed.join('; ')||(ids.length?'Same results':'No checks in either run');
}
const same=(a,b)=>a===b?'Same':'Different';
function comparisonRows(a,b){
  return [
    ['Status',a.status,b.status,same(a.status,b.status)],
    ['Solver and requested model',a.solver,b.solver,same(a.solver,b.solver)],
    ['Duration',a.time.shown,b.time.shown,numberDifference(a.time,b.time,duration)],
    ['Tool calls',a.tools.shown,b.tools.shown,toolDifference(a.tools,b.tools)],
    ['Files changed',a.files.shown,b.files.shown,fileDifference(a.files,b.files)],
    ...fields.map(([,label,format],i)=>[label,a.usage[i].shown,b.usage[i].shown,numberDifference(a.usage[i],b.usage[i],format)]),
    ['Check results',a.checks.shown,b.checks.shown,checkDifference(a.checks,b.checks)]
  ];
}
async function compare(){
  const request=++comparison,ids=[$('compare-a').value,$('compare-b').value];
  const out=$('comparison');
  if(!ids[0]||!ids[1]||ids[0]===ids[1]){out.replaceChildren();text('compare-notice','Pick two different runs.');return;}
  out.replaceChildren();text('compare-notice','Loading…');
  try{
    // Read the runs before their events, so a run that finishes meanwhile is still marked as in progress.
    const latest=await api('/api/runs');
    const picked=ids.map(id=>latest.find(r=>r.id===id));
    if(picked.some(r=>!r))throw Error('A picked run is no longer listed.');
    const lists=await Promise.all(ids.map(allEvents));
    if(request!==comparison)return;
    const [a,b]=picked.map((r,i)=>compareFacts(r,lists[i]));
    out.replaceChildren(...comparisonRows(a,b).map(([label,...values])=>{
      const item=element('div','cmp');item.append(element('h3','',label));
      ['A','B','Difference'].forEach((name,i)=>{const cell=element('div');cell.append(element('small','',name),element('span','',values[i]));item.append(cell);});
      return item;
    }));
    text('compare-notice','Compared at '+new Date().toLocaleTimeString()+'. Press Compare again to update.');
  }catch(e){if(request===comparison)text('compare-notice','Could not compare: '+e.message);}
}
// A changed choice must not leave the other pair's results on screen.
for(const id of ['compare-a','compare-b'])$(id).addEventListener('change',()=>{comparison++;$('comparison').replaceChildren();text('compare-notice','');});
$('compare').addEventListener('click',compare);
let queueShown='';
function queueItem(title,state,lines){
  const item=document.createElement('div');item.className='task';
  const head=document.createElement('strong');head.textContent=title;
  const status=document.createElement('small');status.className='state '+state;status.textContent=state.replaceAll('_',' ').toUpperCase();
  item.append(status,head);
  for(const line of lines.filter(Boolean)){const p=document.createElement('p');p.textContent=line;item.append(p);}
  return item;
}
const when=value=>value?new Date(value).toLocaleString():'';
async function refreshQueue(){
  const response=await fetch('/api/queue');
  if(response.status===404){$('queue').hidden=true;return;}
  $('queue').hidden=false;
  if(!response.ok){text('queue-meta','Could not load the queue.');return;}
  const q=await response.json();
  const counts=Object.entries(q.counts).map(([k,v])=>v+' '+k.replaceAll('_',' ')).join(' · ');
  text('queue-meta',counts+' · at '+q.commit.slice(0,7)+(q.stale?' · could not reach the remote, may be out of date':''));
  if(q.commit===queueShown)return;
  queueShown=q.commit;
  const active=q.open.filter(t=>t.status!=='blocked'),blocked=q.open.filter(t=>t.status==='blocked');
  const items=[...active,...blocked].map(t=>queueItem(t.id+' · '+t.title,t.status,[t.worker&&t.worker+' since '+when(t.since),t.review&&'Latest review: '+t.review,t.note]));
  if(!active.length){const p=document.createElement('p');p.textContent='Nothing ready or in progress.';items.unshift(p);}
  $('queue-open').replaceChildren(...items);
  $('queue-recent').replaceChildren(...q.recent.map(t=>queueItem(t.id+' · '+t.title,'complete',[[t.commit&&'commit '+t.commit.slice(0,7),when(t.completed)].filter(Boolean).join(' · ')])));
}
async function refresh(){
  if(loading)return;loading=true;
  try{
    runs=await api('/api/runs');renderRuns();
    if(!selected&&runs.length)await select(runs[0].id);
    // Render only after the events: a new final status with older events looks like an incomplete stream.
    else await refreshEvents();
    if(await loadEndTimes())renderRuns();
  }catch(e){text('notice',e.message);if(!runs.length)loadFailed();}finally{loading=false;}
}
$('task').addEventListener('submit',async e=>{
  e.preventDefault();text('notice','Submitting…');
  try{
    const result=await api('/api/runs',{prompt:$('prompt').value,adapter:$('adapter').value,model:$('model').value,context:$('context').value,focusLimit:Number($('focus-limit').value),timeoutMs:Number($('timeout').value)*1000});
    // A short run can finish before the first list request, so watch it from submission.
    watching.add(result.id);
    text('notice','Run submitted');runs=await api('/api/runs');await select(result.id);
  }catch(e){text('notice',e.message);}
});
$('cancel').addEventListener('click',async()=>{try{await api('/api/runs/'+selected+'/cancel',{});}catch(e){text('notice',e.message);}});
// Fills the form only; the user still has to press Start run.
$('again').addEventListener('click',()=>{
  const spec=runs.find(x=>x.id===selected)?.spec;if(!spec)return;
  const kept=[];
  const choose=(id,value,name)=>{
    const option=[...$(id).options].find(o=>o.value===value);
    if(option&&!option.disabled)$(id).value=value;else kept.push(name);
  };
  const number=(id,value,name)=>{if(known(value))$(id).value=Math.ceil(value);else kept.push(name);};
  $('prompt').value=spec.prompt;
  $('model').value=spec.model||'';
  choose('adapter',spec.adapter,'solver');
  choose('context',spec.context,'context');
  number('focus-limit',spec.focusLimit,'initial focus files');
  number('timeout',known(spec.timeoutMs)?spec.timeoutMs/1000:null,'timeout');
  text('notice','Copied to the form, not submitted.'+(kept.length?' Unavailable, so left unchanged: '+kept.join(', ')+'.':''));
  $('task').scrollIntoView();$('prompt').focus({preventScroll:true});
});
$('notify').addEventListener('click',async()=>{
  try{await Notification.requestPermission();}catch{}
  renderNotify();
});
$('filter').addEventListener('input',()=>{eventLimit=EVENT_PAGE;resetEvents();});
$('older').addEventListener('click',showOlder);
document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',()=>showView(b.dataset.view)));
async function init(){
  try{
    project=await api('/api/project');text('project',project.name+' · pinned '+project.base.slice(0,12));
    text('mode',project.native?'Trusted native mode':'Demo / no native execution');
    text('policy','Checks: '+(project.checks.map(c=>c.id).join(', ')||'none — results will be unverified')+'. Write scope: '+JSON.stringify(project.policy||{})+'. No automatic merge.');
    for(const opt of $('adapter').options)opt.disabled=opt.value==='mock'?!project.demo:!project.native;
    $('adapter').value=project.native?'claude':'mock';
    if(project.demo)$('prompt').value='Change answer.txt to contain 42 followed by a newline.';
    refreshQueue().catch(()=>{});setInterval(()=>refreshQueue().catch(()=>{}),30000);
    await refresh();setInterval(refresh,1500);
  }catch(e){text('notice',e.message);loadFailed();}
}
init();
