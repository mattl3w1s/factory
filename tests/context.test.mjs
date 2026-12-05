import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { initializeContext,invokeContext,searchFiles,symbols,neighbors } from '../src/context.mjs';
import { indexRepo } from '../src/graph.mjs';
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'factory-context-'));
  const repo=join(root,'repo'),runRoot=join(root,'run'),dataRoot=join(root,'data');
  mkdirSync(repo);mkdirSync(runRoot);mkdirSync(join(repo,'src'));
  writeFileSync(join(repo,'src/a.mjs'),"import { db } from './db.mjs';\nexport function pay() { return db; }\n");
  writeFileSync(join(repo,'src/db.mjs'),'export const db = 42;\n');
  writeFileSync(join(repo,'unrelated.py'),'def pay_other():\n    return 0\n');
  execFileSync('git',['init','-q',repo]);execFileSync('git',['-C',repo,'add','.']);
  const graph=indexRepo(repo),store=new Store(dataRoot),id=store.create({prompt:'pay'});
  const meta={repo,runRoot,dataRoot,id,sourceRepo:repo,base:'fixture',graph,focus:{files:[{path:'src/a.mjs'}]}};
  const session=initializeContext(meta);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return {repo,root,store,id,session,graph,meta,call:(action,args)=>invokeContext(session,action,args)};
}
test('focused search, direct read and expansion are independent',t=>{
  const f=fixture(t);
  assert.deepEqual(f.call('focus').files,['src/a.mjs']);
  assert.equal(f.call('search',{query:'pay'}).matches.length,1);
  assert.equal(f.call('search',{query:'pay',all:true}).matches.length,2);
  assert.equal(f.call('read',{path:'unrelated.py',lines:1}).lines[0].text,'def pay_other():');
  assert.equal(f.call('expand',{path:'src/a.mjs'}).added,1);
  assert.equal(f.call('search',{query:'42'}).matches[0].path,'src/db.mjs');
  assert.equal(f.call('refs',{query:'pay',all:true}).matches.length,1);
  assert.equal(f.store.events(f.id).filter(e=>e.kind==='context.tool').length,7);
});
test('search reads current working tree and honors bounds',t=>{
  const f=fixture(t);
  writeFileSync(join(f.repo,'new.txt'),'pay\npay\n');
  const r=f.call('search',{query:'pay',all:true,limit:1});
  assert.equal(r.matches.length,1);assert.equal(r.truncated,true);
  assert.equal(f.call('search',{query:'pay',all:true}).matches.length,4);
  assert.throws(()=>f.call('read',{path:'../secret'}));
  assert.throws(()=>f.call('search',{query:'pay',limit:0}));
});
test('symbol fallback and graph edges carry honest provenance',t=>{
  const f=fixture(t);
  assert.equal(f.call('symbols',{query:'pay',all:true,backend:'regex'}).matches.length,2);
  const edge=f.call('neighbors',{path:'src/a.mjs'}).matches[0];
  assert.equal(edge.path,'src/db.mjs');assert.equal(edge.provenance,'regex-heuristic');
  assert.equal(neighbors(f.graph,'not-present').known,false);
});
test('knowledge persists across runs and marks changed source stale',t=>{
  const f=fixture(t);
  const claim=f.call('remember',{path:'src/a.mjs',statement:'pay calls db'});
  assert.equal(claim.status,'proposed');
  assert.equal(f.call('evidence',{query:'pay'}).matches[0].sourceState,'unchanged');
  writeFileSync(join(f.repo,'src/a.mjs'),'export function pay() { return 7; }\n');
  const runRoot=join(f.root,'run2');mkdirSync(runRoot);
  const id=f.store.create({prompt:'next'});
  const other=initializeContext({...f.meta,runRoot,id});
  const matches=invokeContext(other,'evidence',{query:'pay'}).matches;
  assert.equal(matches[0].id,claim.id);assert.equal(matches[0].sourceState,'stale-or-missing');
});
