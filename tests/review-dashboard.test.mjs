import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../web/app.js',import.meta.url),'utf8');

// Just enough DOM for app.js. Assigning markup is an error.
class El{
  constructor(tag){Object.assign(this,{tag,children:[],own:'',className:'',value:'',options:[],parent:null});}
  set innerHTML(v){throw Error('innerHTML used');}
  set outerHTML(v){throw Error('outerHTML used');}
  insertAdjacentHTML(){throw Error('insertAdjacentHTML used');}
  get textContent(){return this.own+this.children.map(c=>c.textContent).join('\n');}
  set textContent(v){this.own=String(v);this.children=[];}
  get firstChild(){return this.children[0];}
  adopt(list){return list.map(c=>{const n=typeof c==='string'?Object.assign(new El('#text'),{own:c}):c;n.parent=this;return n;});}
  append(...c){this.children.push(...this.adopt(c));}
  prepend(...c){this.children.unshift(...this.adopt(c));}
  replaceChildren(...c){this.own='';this.children=this.adopt(c);}
  after(...c){const p=this.parent;p.children.splice(p.children.indexOf(this)+1,0,...p.adopt(c));}
  remove(){this.parent.children.splice(this.parent.children.indexOf(this),1);}
  addEventListener(){}
  find(pred){return [this,...this.children.flatMap(c=>c.find(()=>true))].filter(pred);}
}

async function page(run,events=[]){
  const ids=new Map();
  const $=id=>ids.get(id)??ids.set(id,new El('div')).get(id);
  const replies={'/api/project':{name:'p',base:'a'.repeat(40),native:true,checks:[]},'/api/runs':[run]};
  const context=vm.createContext({
    document:{getElementById:$,createElement:t=>new El(t),createTextNode:t=>Object.assign(new El('#text'),{own:t}),querySelector:()=>({content:'t'}),querySelectorAll:()=>[]},
    window:{},setInterval(){},
    fetch:async path=>({ok:true,json:async()=>structuredClone(path.includes('/events')?events.filter(e=>e.seq>Number(path.split('after=')[1])):replies[path]??{open:[],recent:[]})})
  });
  vm.runInContext(source,context);
  for(let i=0;i<20;i++)await new Promise(setImmediate);
  const summary=$('summary');
  const fact=name=>{const dl=summary.find(e=>e.tag==='dl').flatMap(d=>d.children);const i=dl.findIndex(e=>e.tag==='dt'&&e.textContent===name);return dl[i+1]?.textContent;};
  const review=summary.find(e=>e.className==='review')[0];
  const rows=el=>el.find(e=>e.tag==='tr').map(tr=>tr.children.map(td=>td.textContent));
  return {context,summary,fact,review,rows,list:$('runs').textContent};
}

const usage={input:10,output:2,cacheRead:30,cacheWrite:0,usd:0.5};
const run=(status,result,extra={})=>({id:'r1',status,created:'2026-01-01T00:00:00.000Z',spec:{adapter:'claude',context:'minimal',prompt:'task',model:''},usage:{...usage},result,...extra});
const ev=(seq,kind,payload={})=>({seq,kind,payload,ts:'2026-01-01T00:00:0'+seq+'.000Z'});
const reviewed=(verdict,extra={})=>({verdict,findings:[],adapter:'claude',model:'reviewer-model',...extra});
const split={solver:usage,reviewer:{input:5,output:1,cacheRead:3,cacheWrite:0},total:{input:15,output:3,cacheRead:33,cacheWrite:0}};

test('rejected shows findings, reviewer model and separate usage as text',async()=>{
  const finding='<img src=x onerror=alert(1)>';
  const p=await page(run('rejected',{checks:[{id:'c',passed:true}],review:reviewed('changes_required',{findings:[finding]}),usage:split}));
  assert.match(p.fact('Verification'),/^Not verified · rejected by review · 1 of 1 checks passed/);
  assert.equal(p.fact('Review'),'Changes required');
  assert.match(p.list,/REJECTED · claude/);
  assert.equal(p.review.find(e=>e.tag==='li')[0].textContent,finding);
  assert.equal(p.summary.find(e=>e.tag==='img').length,0);
  assert.match(p.review.textContent,/reviewer-model/);
  const rows=p.rows(p.review);
  assert.deepEqual(rows.find(r=>r[0]==='Input tokens').slice(1),['10','5','15']);
  // The reviewer reported no cost: unknown, not zero, and so is the total.
  assert.deepEqual(rows.find(r=>r[0].startsWith('Reported cost')).slice(1),['$0.5000','Unknown','Unknown']);
});

test('unreviewed is a distinct finished state and an early exit marks usage partial',async()=>{
  const p=await page(run('unreviewed',{review:reviewed(null,{reason:'Reviewer exited with code 1',model:null}),usage:{...split,total:{}}}));
  assert.match(p.fact('Verification'),/^Not verified · unreviewed/);
  assert.equal(p.fact('Review'),'Not reviewed · no verdict');
  assert.match(p.review.textContent,/Reviewer exited with code 1/);
  assert.match(p.review.textContent,/Reviewer model\nUnknown/);
  assert.deepEqual(p.rows(p.review).find(r=>r[0]==='Input tokens').slice(1),['10','5 · partial','Unknown']);
  assert.equal(vm.runInContext("FINISHED.includes('unreviewed')&&FINISHED.includes('rejected')&&!active(runs[0])",p.context),true);
});

test('a review in progress is shown',async()=>{
  const p=await page(run('verifying',null),[ev(1,'review.start',{adapter:'claude',model:'reviewer-model'})]);
  assert.match(p.fact('Verification'),/^In progress · review in progress/);
  assert.equal(p.fact('Review'),'Review in progress');
  assert.match(p.review.textContent,/reviewer-model/);
});

test('an interrupted review is not approval and its usage is partial',async()=>{
  const p=await page(run('interrupted',null),[ev(1,'review.start',{adapter:'claude',model:null})]);
  assert.equal(p.fact('Review'),'Not reviewed · review did not finish');
  assert.deepEqual(p.rows(p.summary).find(r=>r[0]==='Input tokens'),['Input tokens','10','Partial · review did not finish']);
});

test('reviewer usage reports count towards run coverage',async()=>{
  const p=await page(run('verified',{review:reviewed('approve'),usage:split}),[ev(1,'usage',{kind:'delta',input:10}),ev(2,'review.usage',{kind:'delta'})]);
  assert.equal(p.fact('Review'),'Approved');
  assert.deepEqual(p.rows(p.summary).find(r=>r[0]==='Input tokens'),['Input tokens','10','Partial · 1 of 2 usage reports']);
  assert.doesNotMatch(p.list,/not reviewed/);
});

test('a run made before reviews is marked not reviewed',async()=>{
  const p=await page(run('verified',{checks:[{id:'c',passed:true}]}));
  assert.equal(p.fact('Verification'),'Verified · 1 of 1 checks passed (c: passed)');
  assert.equal(p.fact('Review'),'Not reviewed');
  assert.match(p.list,/VERIFIED · claude · not reviewed/);
  assert.equal(p.review,undefined);
});
