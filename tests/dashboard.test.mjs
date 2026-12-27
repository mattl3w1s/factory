import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request } from 'node:http';
import { Store } from '../src/store.mjs';
import { Kernel } from '../src/kernel.mjs';
import { demoProject } from '../src/demo.mjs';
import { createDashboard } from '../src/server.mjs';

test('loopback dashboard submits and observes a verified demo run',async t=>{
  const root=mkdtempSync(join(tmpdir(),'factory-dashboard-'));
  const store=new Store(root);
  const kernel=new Kernel(store,demoProject(root));
  const server=createDashboard(kernel,{port:0});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));store.close();rmSync(root,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port;
  const body=JSON.stringify({adapter:'mock',prompt:'Set answer.txt to 42'});
  const headers={'Content-Type':'application/json'};
  const rejected=await fetch(url+'/api/runs',{method:'POST',headers,body});
  assert.equal(rejected.status,403);
  const html=await (await fetch(url)).text();
  const token=html.match(/name="factory-token" content="([a-f0-9]+)"/)[1];
  const result=await fetch(url+'/api/runs',{method:'POST',headers:{...headers,'X-Factory-Token':token},body});
  assert.equal(result.status,202);
  const {id}=await result.json();
  for(let i=0;i<50&&store.get(id).status!=='verified';i++)await new Promise(r=>setTimeout(r,20));
  assert.equal(store.get(id).status,'verified');
  const events=await (await fetch(url+'/api/runs/'+id+'/events')).json();
  assert.ok(events.some(e=>e.kind==='prompt.submitted'));
  const patch=await (await fetch(url+'/api/runs/'+id+'/patch')).text();
  assert.match(patch,/\+42/);
});

function call(port,{host,method='GET',path='/',headers={},body}){
  return new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,method,path,headers:{...headers,Host:host}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,text}));
    });
    req.on('error',reject);req.end(body);
  });
}

test('public host is opt-in, exact, origin-checked and view-only by default',async t=>{
  const root=mkdtempSync(join(tmpdir(),'factory-remote-'));
  const store=new Store(root);
  const kernel=new Kernel(store,demoProject(root));
  const host='factory.example.com';
  const servers=[createDashboard(kernel,{port:0,publicHost:undefined}),createDashboard(kernel,{port:0,publicHost:host,remoteSubmit:false}),createDashboard(kernel,{port:0,publicHost:host,remoteSubmit:true})];
  for(const s of servers){s.listen(0,'127.0.0.1');await once(s,'listening');}
  t.after(async()=>{for(const s of servers)await new Promise(r=>s.close(r));store.close();rmSync(root,{recursive:true,force:true});});
  const [off,view,write]=servers.map(s=>s.address().port);
  assert.equal((await call(off,{host})).status,403);
  assert.equal((await call(view,{host:'evil.example.com'})).status,403);
  assert.equal((await call(view,{host,headers:{Origin:'https://evil.example.com'}})).status,403);
  assert.equal((await call(view,{host,headers:{Origin:'http://'+host}})).status,403);
  const post=async port=>{
    const html=(await call(port,{host})).text;
    const token=html.match(/name="factory-token" content="([a-f0-9]+)"/)[1];
    return call(port,{host,method:'POST',path:'/api/runs',headers:{Origin:'https://'+host,'Content-Type':'application/json','X-Factory-Token':token},body:JSON.stringify({adapter:'mock',prompt:'Set answer.txt to 42'})});
  };
  const refused=await post(view);
  assert.equal(refused.status,403);
  assert.match(refused.text,/view-only/);
  assert.equal(store.list().length,0);
  const accepted=await post(write);
  assert.equal(accepted.status,202);
  const {id}=JSON.parse(accepted.text);
  for(let i=0;i<50&&store.get(id).status!=='verified';i++)await new Promise(r=>setTimeout(r,20));
  assert.equal(store.get(id).status,'verified');
  assert.throws(()=>createDashboard(kernel,{publicHost:'bad host'}),/Invalid public host/);
});

test('queue endpoint summarizes the committed queue and is absent without one',async t=>{
  const root=mkdtempSync(join(tmpdir(),'factory-queue-'));
  const store=new Store(root);
  const project=demoProject(root);
  const server=createDashboard(new Kernel(store,project),{port:0,publicHost:undefined});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(r=>server.close(r));store.close();rmSync(root,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port+'/api/queue';
  assert.equal((await fetch(url)).status,404);
  mkdirSync(join(project.repo,'coordination'));
  writeFileSync(join(project.repo,'coordination/queue.json'),JSON.stringify({tasks:[
    {id:'F-1',title:'done',status:'complete'},
    {id:'F-2',title:'busy',status:'claimed',claim:{worker_id:'I-x',claimed_at:'2026-01-01T00:00:00Z'},history:[{reason:'n'}]}]}));
  for(const args of [['add','coordination'],['-c','user.name=t','-c','user.email=t@example.invalid','commit','-qm','queue']])
    execFileSync('git',['-C',project.repo,...args]);
  const q=await (await fetch(url)).json();
  assert.deepEqual(q.counts,{complete:1,claimed:1});
  assert.equal(q.open[0].worker,'I-x');
  assert.equal(q.recent[0].id,'F-1');
  assert.equal(q.stale,false);
});
