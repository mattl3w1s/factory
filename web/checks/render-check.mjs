#!/usr/bin/env node
// Runs the real web/app.js against a minimal stand-in DOM with a large fixture, and asserts
// that the number of nodes stays bounded. It checks no layout, styling or timing.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

if(!process.argv.includes('--self-test')){console.error('Usage: node web/checks/render-check.mjs --self-test');process.exit(2);}

let created=0;
class Node{
  constructor(tag){created++;this.tag=tag;this.childNodes=[];this.parent=null;this.listeners={};this.dataset={};this.hidden=false;this.value='';this.className='';this._open=false;
    this.classList={toggle:()=>{}};}
  get children(){return this.childNodes.filter(n=>n.tag!=='#text');}
  get firstChild(){return this.childNodes[0]??null;}
  get options(){return this.children;}
  get textContent(){return this.tag==='#text'?this.data:this.childNodes.map(n=>n.textContent).join('');}
  set textContent(v){this.replaceChildren();if(String(v)!=='')this.append(String(v));}
  set innerHTML(v){throw Error('innerHTML is not allowed');}
  adopt(items){return items.flatMap(item=>{
    const nodes=typeof item!=='object'?[textNode(item)]:item.tag==='#fragment'?item.childNodes.splice(0):[item];
    for(const n of nodes){n.remove();n.parent=this;}
    return nodes;
  });}
  append(...items){for(const n of this.adopt(items))this.childNodes.push(n);}
  prepend(...items){this.childNodes.unshift(...this.adopt(items));}
  after(...items){const nodes=this.parent.adopt(items);this.parent.childNodes.splice(this.parent.childNodes.indexOf(this)+1,0,...nodes);}
  replaceChildren(...items){for(const n of this.childNodes)n.parent=null;this.childNodes=[];this.append(...items);}
  remove(){if(!this.parent)return;this.parent.childNodes.splice(this.parent.childNodes.indexOf(this),1);this.parent=null;}
  addEventListener(type,fn){this.listeners[type]=fn;}
  fire(type){return this.listeners[type]?.({preventDefault(){}});}
  get open(){return this._open;}
  set open(v){const changed=this._open!==v;this._open=v;if(changed)this.fire('toggle');}
}
const textNode=data=>{const n=new Node('#text');n.data=String(data);return n;};
const size=n=>1+n.childNodes.reduce((s,c)=>s+size(c),0);
const all=(n,test,found=[])=>{if(test(n))found.push(n);for(const c of n.childNodes)all(c,test,found);return found;};

// Elements with an id, as in index.html, including the nesting that the script relies on.
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const ids=new Map([...html.matchAll(/<([a-z0-9]+)\b[^>]*?\sid="([^"]+)"/g)].map(([,tag,id])=>[id,new Node(tag)]));
ids.get('events').append(ids.get('older'),ids.get('event-rows'));
const tabs=['events','prompt','patch','graph','context'].map(view=>{const b=new Node('button');b.dataset.view=view;return b;});

const EVENTS=3000,t0=Date.parse('2026-01-01T00:00:00Z');
const runs=Array.from({length:200},(_,i)=>({id:'run-'+i,status:'verified',created:new Date(t0-i*60000).toISOString(),spec:{adapter:'claude',context:'minimal',prompt:'<img src=x> run '+i},usage:{},result:{checks:[]}}));
const events=Array.from({length:EVENTS},(_,i)=>({seq:i+1,ts:new Date(t0+i).toISOString(),kind:i===EVENTS-1?'run.verified':'provider.stdout',payload:{note:'<b>payload '+(i+1)+'</b>'}}));
let patch='';
for(let f=0;patch.length<1048576;f++)patch+=`diff --git a/f${f} b/f${f}\n--- a/f${f}\n+++ b/f${f}\n@@ -1,100 +1,100 @@\n`+'+a changed source line of ordinary length\n'.repeat(200);

const reply=body=>({ok:true,status:200,json:async()=>body,text:async()=>String(body)});
const timers=[];
const context=vm.createContext({
  window:{},console,
  setInterval:fn=>timers.push(fn),
  fetch:async url=>{
    const u=new URL(url,'http://fixture');
    if(u.pathname==='/api/project')return reply({name:'fixture',base:'a'.repeat(40),native:true,checks:[]});
    if(u.pathname==='/api/runs')return reply(structuredClone(runs));
    if(u.pathname.endsWith('/events')){const after=Number(u.searchParams.get('after'));return reply(events.slice(after,after+500));}
    if(u.pathname.endsWith('/patch'))return reply(patch);
    return {ok:false,status:404,json:async()=>({}),text:async()=>''};
  },
  URL,
  document:{
    getElementById:id=>{assert.ok(ids.has(id),'index.html has no id '+id);return ids.get(id);},
    querySelector:()=>({content:'token'}),
    querySelectorAll:()=>tabs,
    createElement:tag=>new Node(tag),
    createDocumentFragment:()=>new Node('#fragment'),
    createTextNode:textNode
  }
});
vm.runInContext(readFileSync(new URL('../app.js',import.meta.url),'utf8'),context);
const settle=async()=>{for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));};
await settle();

const $=id=>ids.get(id);
const rows=()=>$('event-rows').children;
const seq=el=>Number(/#(\d+)$/.exec(el.children[0].textContent)[1]);

// One load reads every page, but only the newest rows are in the page.
assert.equal(rows().length,200);
assert.equal(seq(rows()[0]),EVENTS-199);
assert.equal(seq(rows().at(-1)),EVENTS);
assert.equal($('older').hidden,false);
assert.match($('older').textContent,/2.?800 left/);
assert.ok(size($('events'))<1200,'event log nodes: '+size($('events')));
assert.ok(size($('runs'))<2000,'run list nodes: '+size($('runs')));
assert.equal(all($('events'),n=>n.tag==='pre').length,0,'payloads are not formatted until opened');

// A poll with nothing new creates almost nothing and keeps the same elements.
const poll=timers.at(-1),before={run:$('runs').firstChild,row:rows()[0],coverage:$('coverage').firstChild};
created=0;await poll();await settle();
assert.ok(created<10,'nodes created by an idle poll: '+created);
assert.equal($('runs').firstChild,before.run);
assert.equal(rows()[0],before.row);
assert.equal($('coverage').firstChild,before.coverage);
assert.match($('coverage').textContent,/Unknown/);

// New events are appended and the oldest rows drop out, so the count stays the same.
events.push({seq:EVENTS+1,ts:new Date(t0).toISOString(),kind:'late',payload:{}});
await poll();await settle();
assert.equal(rows().length,200);
assert.equal(seq(rows().at(-1)),EVENTS+1);

// A payload is rendered on opening, as text.
const last=rows().at(-2);last.open=true;
assert.match(last.children[1].textContent,/<b>payload 3000<\/b>/);

// Show more adds one page of earlier events, in order.
$('older').fire('click');
assert.equal(rows().length,400);
assert.deepEqual(rows().map(seq),Array.from({length:400},(_,i)=>EVENTS+1-399+i));

// Filtering searches all events, not only those in the page.
$('filter').value='payload 7<';$('filter').fire('input');
assert.deepEqual(rows().map(seq),[7]);
assert.equal($('older').hidden,true);
$('filter').value='';$('filter').fire('input');
assert.equal(rows().length,200);

// A changed run rebuilds the list once.
runs[1].status='failed';
await poll();await settle();
assert.notEqual($('runs').firstChild,before.run);
assert.match($('runs').children[1].textContent,/FAILED/);

// The 1 MB patch is paged.
await tabs[2].fire('click');await settle();
assert.ok(patch.length>=1048576);
assert.ok(size($('patch'))<3000,'patch nodes: '+size($('patch')));

console.log('render-check passed: event log, run list and patch node counts are bounded');
