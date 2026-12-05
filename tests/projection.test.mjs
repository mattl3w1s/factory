import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {initializeProjection,syncProjection,expandProjection} from '../src/projection.mjs';
function fixture(t){
  const runRoot=mkdtempSync(join(tmpdir(),'factory-view-')),repo=join(runRoot,'repo'),view=join(runRoot,'view');
  mkdirSync(repo);writeFileSync(join(repo,'a.txt'),'old');writeFileSync(join(repo,'hidden.txt'),'hidden');
  writeFileSync(join(repo,'.gitignore'),'cache.txt\n');
  execFileSync('git',['init','-q',repo]);execFileSync('git',['-C',repo,'add','.']);
  t.after(()=>rmSync(runRoot,{recursive:true,force:true}));
  const meta={runRoot,repo,view};initializeProjection(meta,['a.txt']);return meta;
}
test('projection copies only selected files; edits, additions, deletion and expansion synchronize',t=>{
  const m=fixture(t);assert.equal(existsSync(join(m.view,'hidden.txt')),false);
  writeFileSync(join(m.view,'a.txt'),'new');writeFileSync(join(m.view,'b.txt'),'added');writeFileSync(join(m.view,'cache.txt'),'ignored');
  assert.deepEqual(syncProjection(m).changed,['a.txt','b.txt']);
  assert.equal(readFileSync(join(m.repo,'hidden.txt'),'utf8'),'hidden');
  assert.equal(existsSync(join(m.repo,'cache.txt')),false);
  assert.equal(expandProjection(m,['hidden.txt']).added,1);
  assert.equal(readFileSync(join(m.view,'hidden.txt'),'utf8'),'hidden');
  rmSync(join(m.view,'a.txt'));syncProjection(m);
  assert.equal(existsSync(join(m.repo,'a.txt')),false);
});
test('conflicting candidate and view edits are not silently overwritten',t=>{
  const m=fixture(t);writeFileSync(join(m.repo,'a.txt'),'outside');writeFileSync(join(m.view,'a.txt'),'inside');
  assert.throws(()=>syncProjection(m),/Both workspaces changed/);
  assert.equal(readFileSync(join(m.repo,'a.txt'),'utf8'),'outside');
});

import { Store } from '../src/store.mjs';
import { Kernel } from '../src/kernel.mjs';
import { demoProject } from '../src/demo.mjs';
test('projected mock run verifies independently',async t=>{
 const root=mkdtempSync(join(tmpdir(),'factory-projected-run-')),store=new Store(root);
 t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
 const project=demoProject(root),kernel=new Kernel(store,project);
 const {id,done}=kernel.submit({adapter:'mock',prompt:'Set answer.txt to 42',context:'projected',focusLimit:1});
 await done;
 assert.equal(store.get(id).status,'verified',JSON.stringify(store.get(id).result));
 assert.equal(readFileSync(join(project.repo,'answer.txt'),'utf8'),'0\n');
 assert.ok(store.events(id).some(e=>e.kind==='projection.sync'));
});
