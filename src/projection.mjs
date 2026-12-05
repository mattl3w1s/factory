import {mkdirSync,lstatSync,readFileSync,writeFileSync,readdirSync,copyFileSync,chmodSync,rmSync,renameSync} from 'node:fs';
import {join,dirname,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';

const valid=p=>typeof p==='string'&&p.length&&!isAbsolute(p)&&!p.includes('\\')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..'&&x!=='.git');
function state(root,p){
  if(!valid(p))throw Error('Invalid projection path: '+p);
  let f=root;
  for(const part of p.split('/')){
    f=join(f,part);
    let s;try{s=lstatSync(f);}catch(e){if(['ENOENT','ENOTDIR'].includes(e.code))return null;throw e;}
    if(s.isSymbolicLink())throw Error('Projection does not support symlinks: '+p);
  }
  const s=lstatSync(f);
  if(!s.isFile())throw Error('Expected regular file: '+p);
  return {sha:createHash('sha256').update(readFileSync(f)).digest('hex'),mode:s.mode&0o777};
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function copy(from,to,p,s){
  const dst=join(to,p);
  if(!s){rmSync(dst,{force:true});return;}
  mkdirSync(dirname(dst),{recursive:true});copyFileSync(join(from,p),dst);chmodSync(dst,s.mode);
}
function walk(root,sub=''){
  return readdirSync(join(root,sub),{withFileTypes:true}).flatMap(e=>{
    const p=sub?sub+'/'+e.name:e.name;
    if(!valid(p))return [];
    if(e.isDirectory())return walk(root,p);
    if(e.isFile())return [p];
    throw Error('Unsupported projected entry: '+p);
  }).sort();
}
function unignored(repo,paths){
  if(!paths.length)return [];
  const r=spawnSync('git',['-C',repo,'check-ignore','--no-index','-z','--stdin'],{input:paths.join('\0')+'\0',encoding:'utf8',maxBuffer:16*1024*1024});
  if(![0,1].includes(r.status))throw Error('git check-ignore failed: '+(r.stderr||r.error?.message));
  const ignored=new Set(r.stdout.split('\0'));return paths.filter(p=>!ignored.has(p));
}
const manifest=m=>join(m.runRoot,'projection.json');
function save(meta,m){
  const p=manifest(meta);writeFileSync(p+'.tmp',JSON.stringify(m),{mode:0o600});renameSync(p+'.tmp',p);
}
function locked(meta,fn){
  const lock=join(meta.runRoot,'projection.lock');
  try{mkdirSync(lock);}catch(e){if(e.code==='EEXIST')throw Error('Projection busy; retry');throw e;}
  try{return fn();}finally{rmSync(lock,{recursive:true,force:true});}
}
function reveal(meta,m,paths){
  let added=0,skipped=0;
  for(const p of [...new Set(paths)].sort()){
    if(!valid(p)){skipped++;continue;}
    if(Object.hasOwn(m,p))continue;
    let s;try{s=state(meta.repo,p);}catch{skipped++;continue;}
    if(!s){skipped++;continue;}
    if(state(meta.view,p))throw Error('New file conflicts with reveal: '+p);
    copy(meta.repo,meta.view,p,s);m[p]=s;added++;
  }
  return {added,skipped,visible:Object.values(m).filter(Boolean).length};
}
export function initializeProjection(meta,paths){
  mkdirSync(meta.view,{recursive:true});
  return locked(meta,()=>{const m=Object.create(null),r=reveal(meta,m,paths);save(meta,m);return r;});
}
function sync(meta,m){
  const changed=[],refreshed=[];
  for(const p of Object.keys(m).sort()){
    const previous=m[p],a=state(meta.view,p),b=state(meta.repo,p);
    const edited=!same(a,previous),external=!same(b,previous);
    if(edited&&external&&!same(a,b))throw Error('Both workspaces changed '+p);
    if(edited&&!external){copy(meta.view,meta.repo,p,a);changed.push(p);}
    if(external&&!edited){copy(meta.repo,meta.view,p,b);refreshed.push(p);}
    m[p]=edited?a:b;
  }
  for(const p of unignored(meta.repo,walk(meta.view).filter(p=>!Object.hasOwn(m,p)))){
    const a=state(meta.view,p),b=state(meta.repo,p);
    if(b&&!same(a,b))throw Error('New file conflicts with hidden path '+p+'; reveal first');
    if(!b){copy(meta.view,meta.repo,p,a);changed.push(p);}
    m[p]=a;
  }
  return {changed,refreshed,visible:Object.values(m).filter(Boolean).length};
}
function load(meta){return Object.assign(Object.create(null),JSON.parse(readFileSync(manifest(meta),'utf8')));}
export function syncProjection(meta){
  if(!meta.view)return null;
  return locked(meta,()=>{const m=load(meta),r=sync(meta,m);save(meta,m);return r;});
}
export function expandProjection(meta,paths){
  if(!meta.view)return null;
  return locked(meta,()=>{const m=load(meta);sync(meta,m);save(meta,m);const r=reveal(meta,m,paths);save(meta,m);return r;});
}
