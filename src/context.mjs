import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, lstatSync, realpathSync, mkdirSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { indexRepo } from './graph.mjs';
import { Store } from './store.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const order = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const int = (v, fallback, lo, hi) => {
  if(v === undefined) return fallback;
  const n = Number(v);
  if(!Number.isInteger(n)||n<lo||n>hi)throw Error('Expected integer between '+lo+' and '+hi);
  return n;
};
const required = (v,name) => {
  if(typeof v!=='string'||!v.trim()||v.length>2000)throw Error('Missing or invalid '+name);
  return v;
};
const git = (repo,...args) => execFileSync('git',['-C',repo,...args],{encoding:'utf8',maxBuffer:32*1024*1024});

export function livePaths(repo){
  return [...new Set(git(repo,'ls-files','-z','--cached','--others','--exclude-standard').split('\0').filter(Boolean))].sort(order);
}
export function textFile(repo,path,maxBytes=512*1024){
  if(typeof path!=='string'||isAbsolute(path)||path.split('/').some(p=>!p||p==='.'||p==='..'||p==='.git'))return null;
  const full=resolve(repo,path);
  try {
    const stat=lstatSync(full);
    if(!stat.isFile()||stat.size>maxBytes)return null;
    const rel=relative(realpathSync(repo),realpathSync(full));
    if(rel==='..'||rel.startsWith('../')||isAbsolute(rel))return null;
    const bytes=readFileSync(full);
    if(bytes.includes(0))return null;
    return {text:bytes.toString('utf8'),digest:hash(bytes)};
  }catch{return null;}
}
export function searchFiles(repo,paths,query,{limit=30,word=false}={}){
  required(query,'query');
  const q=query.toLowerCase();
  const escaped=query.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');
  const pattern=word?new RegExp('(?:^|[^\\w$])'+escaped+'(?=$|[^\\w$])','i'):null;
  const matches=[];
  let scanned=0,skipped=0,truncated=false;
  outer: for(const path of paths){
    const source=textFile(repo,path);
    if(!source){skipped++;continue;}
    scanned++;
    const lines=source.text.split(/\r?\n/);
    for(let i=0;i<lines.length;i++){
      if(pattern?pattern.test(lines[i]):lines[i].toLowerCase().includes(q)){
        if(matches.length>=limit){truncated=true;break outer;}
        matches.push({path,line:i+1,text:lines[i].slice(0,300)});
      }
    }
  }
  return {matches,scanned,skipped,eligible:paths.length,truncated,provenance:word?'lexical-identifier':'literal-text'};
}
const declarationPatterns=[
  /^\s*(?:(?:export|default|async|public|private|protected|static|abstract|declare)\s+)*(class|interface|type|enum|function|const|let|var)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:async\s+)?(def|class|module)\s+([A-Za-z_][\w:.!?=]*)/,
  /^\s*(?:pub\s+)?(?:async\s+)?(fn|struct|trait|impl|mod)\s+([A-Za-z_][\w]*)/,
  /^\s*(func|type)\s+([A-Za-z_][\w]*)/
];
function fallbackSymbols(repo,paths,query,limit){
  const matches=[];let skipped=0,truncated=false;
  outer: for(const path of paths){
    if(!/\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|swift|kt|php|c|h|cpp|cs)$/.test(path))continue;
    const source=textFile(repo,path);if(!source){skipped++;continue;}
    for(const [i,line] of source.text.split(/\r?\n/).entries()){
      const m=declarationPatterns.map(p=>line.match(p)).find(Boolean);
      if(!m||!m[2].toLowerCase().includes(query.toLowerCase()))continue;
      if(matches.length>=limit){truncated=true;break outer;}
      matches.push({path,line:i+1,name:m[2],kind:m[1],provenance:'declaration-regex'});
    }
  }
  return {matches,backend:'declaration-regex',skipped,truncated};
}
export function symbols(repo,paths,query,{limit=30,backend='auto'}={}){
  if(typeof query!=='string'||query.length>2000)throw Error('Invalid symbol query');
  if(!['auto','regex'].includes(backend))throw Error('Invalid symbol backend');
  // Optional multi-language parser. Its declarations are not resolved references.
  if(backend==='auto'){
    const eligible=paths.filter(p=>!p.includes('\n')&&!p.includes('\r')&&!p.startsWith('-')&&textFile(repo,p));
    if(eligible.length){
      const result=spawnSync(process.env.FACTORY_CTAGS_BIN||'ctags',
        ['--options=NONE','--output-format=json','--fields=+neK','--sort=no','-f','-','-L','-'],
        {cwd:repo,input:eligible.map(p=>'./'+p).join('\n')+'\n',encoding:'utf8',timeout:15000,maxBuffer:16*1024*1024});
      if(result.status===0){
        try{
          const matches=result.stdout.split('\n').filter(Boolean).map(JSON.parse)
            .filter(t=>t._type==='tag'&&typeof t.name==='string'&&Number.isInteger(t.line)&&t.name.toLowerCase().includes(query.toLowerCase()))
            .map(t=>({name:t.name,path:t.path.replace(/^\.\//,''),line:t.line,end:Number.isInteger(t.end)?t.end:undefined,kind:t.kind,scope:t.scope,provenance:'universal-ctags'}))
            .sort((a,b)=>order(a.path,b.path)||a.line-b.line||order(a.name,b.name));
          return {matches:matches.slice(0,limit),backend:'universal-ctags',truncated:matches.length>limit,skipped:paths.length-eligible.length};
        }catch{} // Unsupported output version: fall back explicitly.
      }
    }
  }
  return fallbackSymbols(repo,paths,query,limit);
}
export function neighbors(graph,path,{depth=1,direction='both',limit=30}={}){
  if(!['in','out','both'].includes(direction))throw Error('Invalid direction');
  if(!graph.nodes.some(n=>n.path===path))return {matches:[],known:false,truncated:false};
  const seen=new Set([path]),matches=[],queue=[{path,distance:0}];
  while(queue.length){
    const current=queue.shift();
    if(current.distance>=depth)continue;
    const edges=[];
    for(const edge of graph.edges){
      if(direction!=='in'&&edge.from===current.path)edges.push({path:edge.to,relationship:'imports',provenance:edge.provenance});
      if(direction!=='out'&&edge.to===current.path)edges.push({path:edge.from,relationship:'imported-by',provenance:edge.provenance});
    }
    edges.sort((a,b)=>order(a.path,b.path));
    for(const edge of edges){
      if(seen.has(edge.path))continue;
      if(matches.length>=limit)return {matches,known:true,truncated:true};
      seen.add(edge.path);
      const entry={...edge,via:current.path,distance:current.distance+1};
      matches.push(entry);queue.push(entry);
    }
  }
  return {matches,known:true,truncated:false};
}

function openDb(path){
  const db=new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  return db;
}
export function initializeContext({repo,runRoot,dataRoot,id,sourceRepo,base,graph,focus}){
  const knowledgeRoot=join(dataRoot,'knowledge');
  mkdirSync(knowledgeRoot,{recursive:true,mode:0o700});
  const projectKey=hash(realpathSync(sourceRepo));
  const metadata={repo,runRoot,dataRoot,id,base,projectKey,knowledgeRoot};
  writeFileSync(join(runRoot,'context-session.json'),JSON.stringify(metadata),{mode:0o600});
  writeFileSync(join(runRoot,'context-graph.json'),JSON.stringify(graph));
  const db=openDb(join(runRoot,'context.sqlite'));
  try{
    db.exec('CREATE TABLE IF NOT EXISTS focus(path TEXT PRIMARY KEY);');
    for(const {path} of focus?.files||[])db.prepare('INSERT OR IGNORE INTO focus VALUES(?)').run(path);
  }finally{db.close();}
  return join(runRoot,'context-session.json');
}
export function contextOperation(meta,action,args={}){
  const repo=meta.repo;
  const db=openDb(join(meta.runRoot,'context.sqlite'));
  let knowledge;
  try{
    const graph=JSON.parse(readFileSync(join(meta.runRoot,'context-graph.json'),'utf8'));
    const all=livePaths(repo);
    const focused=db.prepare('SELECT path FROM focus ORDER BY path').all().map(x=>x.path).filter(p=>all.includes(p));
    const selected=args.all||!focused.length?all:focused;
    const scope=args.all||!focused.length?'all':'focused';
    const limit=int(args.limit,30,1,100);
    const depth=int(args.depth,1,1,4);
    switch(action){
      case 'focus':return {files:focused,total:all.length,defaultScope:scope,expandable:true};
      case 'files':{
        const q=String(args.query||'').toLowerCase();
        const matches=selected.filter(p=>p.toLowerCase().includes(q));
        return {scope,matches:matches.slice(0,limit),truncated:matches.length>limit,total:matches.length};
      }
      case 'search':
      case 'refs':return {scope,...searchFiles(repo,selected,required(args.query,'query'),{limit,word:action==='refs'})};
      case 'symbols':return {scope,...symbols(repo,selected,String(args.query||''),{limit,backend:args.backend||'auto'})};
      case 'read':{
        const path=required(args.path,'path');
        const source=textFile(repo,path);
        if(!source)throw Error('File missing, binary, outside repository, or over 512 KiB; native tools remain available');
        const lines=source.text.split(/\r?\n/);
        const start=int(args.start,1,1,1000000),count=int(args.lines,80,1,200);
        return {path,sha256:source.digest,start,totalLines:lines.length,lines:lines.slice(start-1,start-1+count).map((text,i)=>({line:start+i,text:text.slice(0,1000)})),truncated:start-1+count<lines.length};
      }
      case 'neighbors':return {graphRevision:meta.base,graphKind:'snapshot-import-heuristic',...neighbors(graph,required(args.path,'path'),{depth,direction:args.direction||'both',limit})};
      case 'expand':{
        const target=required(args.path,'path');
        const prefix=target.replace(/\/$/,'');
        const matches=target==='*'?all:all.filter(p=>p===prefix||p.startsWith(prefix+'/'));
        if(!matches.length)throw Error('No matching files; try files with all=true');
        const linked=graph.nodes.some(n=>n.path===target)?neighbors(graph,target,{depth,limit}).matches.map(n=>n.path):[];
        const expanded=[...new Set([...matches,...linked])].filter(p=>all.includes(p));
        db.exec('BEGIN IMMEDIATE');
        try{for(const path of expanded)db.prepare('INSERT OR IGNORE INTO focus VALUES(?)').run(path);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
        const n=db.prepare('SELECT count(*) AS n FROM focus').get().n;
        return {added:expanded.filter(p=>!focused.includes(p)).length,focusSize:n,eligible:all.length,preview:expanded.slice(0,limit)};
      }
      case 'evidence':
      case 'remember':{
        knowledge=openDb(join(meta.knowledgeRoot,meta.projectKey+'.sqlite'));
        knowledge.exec('CREATE TABLE IF NOT EXISTS evidence(id TEXT PRIMARY KEY, statement TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, base TEXT NOT NULL, run TEXT NOT NULL, created TEXT NOT NULL);');
        if(action==='remember'){
          const statement=required(args.statement,'statement');
          const path=required(args.path,'path'), source=textFile(repo,path);
          if(!source)throw Error('Evidence must cite a readable repository file');
          const id=hash(JSON.stringify([statement,path,source.digest]));
          knowledge.prepare('INSERT OR IGNORE INTO evidence VALUES(?,?,?,?,?,?,?)').run(id,statement,path,source.digest,meta.base,meta.id,new Date().toISOString());
          return {id,path,sha256:source.digest,status:'proposed',note:'Recorded claim, not independently verified'};
        }
        const q=String(args.query||'').toLowerCase();
        const rows=knowledge.prepare('SELECT * FROM evidence ORDER BY created DESC,id').all().filter(r=>!q||r.statement.toLowerCase().includes(q)||r.path.toLowerCase().includes(q));
        return {matches:rows.slice(0,limit).map(r=>({...r,status:'proposed',sourceState:textFile(repo,r.path)?.digest===r.sha256?'unchanged':'stale-or-missing'})),truncated:rows.length>limit};
      }
      default:throw Error('Unknown context action: '+action);
    }
  }finally{knowledge?.close();db.close();}
}
export function invokeContext(sessionPath,action,args={}){
  const meta=JSON.parse(readFileSync(sessionPath,'utf8'));
  const start=performance.now();
  let result,error;
  try{result=contextOperation(meta,action,args);return result;}
  catch(e){error=e.message;throw e;}
  finally{
    const store=new Store(meta.dataRoot);
    try{store.event(meta.id,'context.tool',{action,args,ms:Math.round(performance.now()-start),resultBytes:result?Buffer.byteLength(JSON.stringify(result)):0,scope:result?.scope??null,returned:result?.matches?.length??result?.lines?.length??null,truncated:result?.truncated??null,error:error??null});}finally{store.close();}
  }
}
