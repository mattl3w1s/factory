#!/usr/bin/env node
// Self-test for the outline context operation. Prints response bytes; bytes are not tokens.
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../../src/store.mjs';
import { initializeContext,contextOperation } from '../../src/context.mjs';
import { indexRepo } from '../../src/graph.mjs';

const root=mkdtempSync(join(tmpdir(),'factory-outline-'));
try{
  const repo=join(root,'repo'),runRoot=join(root,'run'),dataRoot=join(root,'data');
  mkdirSync(repo);mkdirSync(runRoot);
  // 20 declarations over 200 lines, so one read call covers the whole file.
  const source=Array.from({length:20},(_,i)=>['export function step'+i+'(input) {',...Array(8).fill('  input += 1; // filler body line'),i===19?'}':'  return input; }'].join('\n')).join('\n');
  writeFileSync(join(repo,'big.mjs'),source);
  writeFileSync(join(repo,'focus.mjs'),'export const here = 1;\n');
  writeFileSync(join(repo,'notes.md'),'# title\n');
  writeFileSync(join(repo,'binary.mjs'),'const a=0;\0');
  writeFileSync(join(repo,'long.mjs'),Array.from({length:100},(_,i)=>'const '+'n'.repeat(400)+i+'=0;').join('\n'));
  writeFileSync(join(root,'outside.mjs'),'const secret=1;\n');
  execFileSync('git',['init','-q',repo]);execFileSync('git',['-C',repo,'add','.']);
  const store=new Store(dataRoot),id=store.create({prompt:'outline'});store.close();
  const session=initializeContext({repo,runRoot,dataRoot,id,sourceRepo:repo,base:'fixture',graph:indexRepo(repo),focus:{files:[{path:'focus.mjs'}]}});
  const meta=JSON.parse(readFileSync(session,'utf8'));
  const call=(action,args)=>contextOperation(meta,action,args);
  const size=value=>Buffer.byteLength(JSON.stringify(value));

  const whole=call('read',{path:'big.mjs',lines:200});
  assert.equal(whole.truncated,false);
  const listed=call('outline',{path:'big.mjs',backend:'regex'});
  assert.equal(listed.backend,'declaration-regex');
  assert.deepEqual(listed.matches.map(m=>[m.line,m.name]),Array.from({length:20},(_,i)=>[i*10+1,'step'+i]));
  assert.equal(listed.sha256,whole.sha256);
  assert.equal(listed.totalLines,200);
  assert.equal(listed.truncated,false);
  assert.ok(size(listed)<size(whole)/4);

  const limited=call('outline',{path:'big.mjs',backend:'regex',limit:5});
  assert.equal(limited.matches.length,5);
  assert.equal(limited.truncated,true);
  const long=call('outline',{path:'long.mjs',backend:'regex',limit:100});
  assert.equal(long.truncated,true);
  assert.ok(long.matches.every(m=>m.name.length===200&&m.clipped));
  assert.ok(size(long)<17000);

  const unknown=call('outline',{path:'notes.md',backend:'regex'});
  assert.equal(unknown.known,false);
  assert.ok(unknown.note);
  for(const path of ['missing.mjs','binary.mjs','../outside.mjs',join(root,'outside.mjs'),'.git/config']){
    assert.throws(()=>call('read',{path}),/File missing/);
    assert.throws(()=>call('outline',{path}),/File missing/);
  }
  assert.throws(()=>call('outline',{}),/path/);

  const cli=fileURLToPath(new URL('../../src/context-cli.mjs',import.meta.url));
  const out=JSON.parse(execFileSync(process.execPath,[cli,'outline','big.mjs','--backend','regex'],{encoding:'utf8',env:{...process.env,FACTORY_CONTEXT_SESSION:session},stdio:['ignore','pipe','ignore']}));
  assert.deepEqual(out,JSON.parse(JSON.stringify(listed)));

  const auto=call('outline',{path:'big.mjs'});
  console.log(JSON.stringify({ok:true,fileBytes:Buffer.byteLength(source),wholeReadResponseBytes:size(whole),outlineResponseBytes:size(listed),autoBackend:auto.backend,autoResponseBytes:size(auto)}));
}finally{rmSync(root,{recursive:true,force:true});}
