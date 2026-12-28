import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, lstatSync, realpathSync, mkdirSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { indexRepo } from './graph.mjs';
import { Store } from './store.mjs';
import { initializeProjection,syncProjection,expandProjection } from './projection.mjs';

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
const SNIPPET_UNITS=300;
// toLowerCase can lengthen a character (U+0130), so map a lowercased index back to the original line.
function originalRange(line,lowerIndex){
  let start=0,lower=0;
  for(const char of line){
    lower+=char.toLowerCase().length;
    if(lower>lowerIndex)return [start,start+char.length];
    start+=char.length;
  }
  return [start,start];
}
// Offsets and lengths are UTF-16 code units of the original line.
function snippet(line,matchStart,matchEnd){
  let start=0,end=line.length;
  if(line.length>SNIPPET_UNITS){
    const before=Math.max(0,Math.floor((SNIPPET_UNITS-(matchEnd-matchStart))/2));
    start=Math.max(0,Math.min(matchStart-before,line.length-SNIPPET_UNITS));
    end=start+SNIPPET_UNITS;
    // Do not cut a surrogate pair at either edge.
    if(start<matchStart&&line.codePointAt(start-1)>0xffff)start++;
    if(line.codePointAt(end-1)>0xffff)end--;
  }
  return {text:line.slice(start,end),snippetStart:start,snippetEnd:end,clipped:start>0||end<line.length,matchStart,matchOffset:matchStart-start,units:'utf16-code-units'};
}
// Takes one file from each top-level directory in turn (root files count as one), keeping path order within each.
function spread(files){
  const groups=new Map();
  for(const file of files){
    const top=file.path.includes('/')?file.path.slice(0,file.path.indexOf('/')):'';
    if(!groups.has(top))groups.set(top,[]);
    groups.get(top).push(file);
  }
  return [...groups.values()].flatMap((group,g)=>group.map((file,i)=>({file,g,i}))).sort((a,b)=>a.i-b.i||a.g-b.g).map(x=>x.file);
}
export function searchFiles(repo,paths,query,{limit=30,word=false}={}){
  required(query,'query');
  const q=query.toLowerCase();
  const escaped=query.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');
  const pattern=word?new RegExp('(?:^|[^\\w$])'+escaped+'(?=$|[^\\w$])','i'):null;
  const hits=[];
  let scanned=0,skipped=0;
  // Every eligible file is scanned, so that one with many hits cannot hide the files after it.
  for(const path of [...paths].sort(order)){
    const source=textFile(repo,path);
    if(!source){skipped++;continue;}
    scanned++;
    const lines=source.text.split(/\r?\n/);
    const file={path,total:0,kept:[],returned:0};
    for(let i=0;i<lines.length;i++){
      const line=lines[i];
      const found=pattern?pattern.exec(line):null;
      const lowerIndex=pattern?-1:line.toLowerCase().indexOf(q);
      if(!found&&lowerIndex<0)continue;
      file.total++;
      if(file.kept.length>=limit)continue;
      // The word pattern may consume one leading delimiter; its trailing boundary is zero-width.
      const [matchStart,matchEnd]=found
        ?[found.index+found[0].length-query.length,found.index+found[0].length]
        :[originalRange(line,lowerIndex)[0],originalRange(line,lowerIndex+q.length-1)[1]];
      file.kept.push({path,line:i+1,...snippet(line,matchStart,matchEnd)});
    }
    if(file.total)hits.push(file);
  }
  const ranked=spread(hits);
  let left=Math.min(limit,hits.reduce((n,file)=>n+file.kept.length,0));
  for(let round=0;left>0;round++)for(const file of ranked){
    if(left>0&&round<file.kept.length){file.returned++;left--;}
  }
  const matches=hits.flatMap(file=>file.kept.slice(0,file.returned));
  const omitted=ranked.filter(file=>file.total>file.returned).map(file=>({path:file.path,hits:file.total-file.returned}));
  return {matches,scanned,skipped,eligible:paths.length,truncated:omitted.length>0,matchingFiles:hits.length,
    ...(omitted.length?{omitted:omitted.slice(0,limit),omittedHits:omitted.reduce((n,file)=>n+file.hits,0),unlistedOmittedFiles:Math.max(0,omitted.length-limit)}:{}),
    provenance:word?'lexical-identifier':'literal-text'};
}
const declarationPatterns=[
  /^\s*(?:(?:export|default|async|public|private|protected|static|abstract|declare)\s+)*(class|interface|type|enum|function|const|let|var)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:async\s+)?(def|class|module)\s+([A-Za-z_][\w:.!?=]*)/,
  /^\s*(?:pub\s+)?(?:async\s+)?(fn|struct|trait|impl|mod)\s+([A-Za-z_][\w]*)/,
  /^\s*(func|type)\s+([A-Za-z_][\w]*)/
];
// Blank comment, string, template and regex contents, keeping offsets, so braces and names can be trusted.
function maskCode(text){
  const out=text.split(''),templates=[];let depth=0,last='';
  const blank=(a,b)=>{for(let k=a;k<b;k++)if(out[k]!=='\n')out[k]=' ';};
  const template=from=>{
    let k=from;
    while(k<text.length&&text[k]!=='`'&&!(text[k]==='$'&&text[k+1]==='{'))k+=text[k]==='\\'?2:1;
    blank(from,Math.min(k,text.length));
    if(text[k]==='$'){templates.push(depth++);last='{';return k+1;}
    last='`';return k;
  };
  for(let i=0;i<text.length;i++){
    const c=text[i],n=text[i+1];
    if(c==='/'&&(n==='/'||n==='*')){
      const close=text.indexOf(n==='/'?'\n':'*/',i+2),end=close<0?text.length:close+(n==='/'?0:2);
      blank(i,end);i=end-1;continue;
    }
    const regex=c==='/'&&(/^$|[([{,;=:!&|?+\-*%>~^}]$/.test(last)||/(?:^|[^\w$.])(?:return|typeof|case|yield|await)\s*$/.test(text.slice(Math.max(0,i-10),i))||
      /\b(?:if|while|for)\s*\([^()\n]*\)\s*$/.test(text.slice(Math.max(0,i-80),i)));
    if(c==='"'||c==="'"||regex){
      let k=i+1,set=false;
      for(;k<text.length&&text[k]!=='\n';k++){
        if(text[k]==='\\'){k++;continue;}
        if(regex&&(text[k]==='['||text[k]===']'))set=text[k]==='[';
        else if(text[k]===c&&!set)break;
      }
      // An unmatched quote on a line is JSX text or similar, not a string.
      if(text[k]===c){blank(i+1,k);i=k;last=')';continue;}
    }
    if(c==='`'){i=template(i+1);continue;}
    if(c==='{')depth++;
    else if(c==='}'){
      depth--;
      if(templates.at(-1)===depth){templates.pop();i=template(i+1);continue;}
    }
    if(!/\s/.test(c))last=c;
  }
  return out.join('');
}
const methodHead=/(?:^|\n)[ \t]*(?:@[\w$.]+(?:\([^()\n]*\))?\s+)*(?:(?:public|private|protected|static|async|override|abstract|readonly|get|set)\s+|\*\s*)*(#?[A-Za-z_$][\w$]*)(?:\s*\?)?(?:\s*<[^()]*>)?$/;
const objectHead=new RegExp('^\\s*'+methodHead.source.slice('(?:^|\\n)[ \\t]*'.length));
// Brace-level heuristic for JavaScript and TypeScript, not a parser: finds methods with bodies in
// class and object literals, and tells which offsets are inside a function body.
function scanScript(text){
  const code=maskCode(text),methods=[],changes=[[0,false]],parens=[],openers=new Map();
  const frames=[{kind:'block',start:0,parens:0,fn:false}];
  let pendingClass=null;
  for(let i=0;i<code.length;i++){
    const c=code[i],top=frames.at(-1);
    if(c==='c'&&/^class(?![\w$]|\s*[:(=,])/.test(code.slice(i,i+40))&&!/[\w$.#]/.test(code[i-1]||''))pendingClass=parens.length;
    else if(c==='('||c==='[')parens.push(i);
    else if(c===')'||c===']')openers.set(i,parens.pop());
    else if((c===';'||(c===','&&top.kind==='object'))&&parens.length===top.parens)top.start=i+1;
    else if(c==='{'){
      const from=Math.max(0,i-300),tail=code.slice(from,i).trimEnd(),prev=tail.at(-1)||'';
      const typed=/\)\s*:\s*[^;{}()=]*$/.exec(tail);
      const close=prev===')'?from+tail.length-1:typed?from+typed.index:undefined;
      const member=(top.kind==='class'||top.kind==='object')&&parens.length===top.parens;
      let kind='block';
      if(pendingClass===parens.length){kind='class';pendingClass=null;}
      else if(tail.endsWith('=>')||(top.kind==='class'&&/(?:^|[^\w$.])static$/.test(tail)))kind='function';
      else if(close!==undefined){
        const open=openers.get(close);
        if(open!==undefined){
          const head=code.slice(Math.max(top.start,open-4000),open).trimEnd();
          const name=member&&(top.kind==='class'?methodHead:objectHead).exec(head)?.[1];
          if(name&&!/^(?:if|for|while|switch|with)$/.test(name))
            methods.push({name,offset:Math.max(top.start,open-4000)+head.lastIndexOf(name)});
          if(name||!/(?:^|[^\w$.])(?:if|for|for\s+await|while|switch|catch|with)$/.test(code.slice(Math.max(0,open-40),open).trimEnd()))kind='function';
        }
      }
      else if(/[=([,?|&+.]/.test(prev)||/(?:^|[^\w$.])(?:return|default|yield|await)$/.test(tail)||
        (prev===':'&&(top.kind==='object'||parens.length>top.parens||/\?[^;{}]*:$/.test(tail))))kind='object';
      const fn=top.fn||kind==='function';
      frames.push({kind,start:i+1,parens:parens.length,fn});changes.push([i+1,fn]);
    }
    else if(c==='}'&&frames.length>1){
      frames.pop();const parent=frames.at(-1);
      // A brace inside parentheses, such as a destructured parameter, does not end a member.
      if(parens.length===parent.parens)parent.start=i+1;
      changes.push([i,parent.fn]);
    }
  }
  const last=(list,offset,at)=>{let a=0,b=list.length-1;while(a<b){const m=(a+b+1)>>1;if(at(list[m])<=offset)a=m;else b=m-1;}return a;};
  const starts=[0];for(let i=0;i<text.length;i++)if(text[i]==='\n')starts.push(i+1);
  return {
    methods:methods.map(m=>({name:m.name,line:last(starts,m.offset,x=>x)+1,offset:m.offset})),
    local:offset=>changes[last(changes,offset,x=>x[0])][1],
    offsetOf:(line,name)=>starts[line-1]+Math.max(0,(text.split('\n')[line-1]??'').indexOf(name))
  };
}
const isScript=path=>/\.[cm]?[jt]sx?$/.test(path);
function fallbackSymbols(repo,paths,query,limit){
  const matches=[];let skipped=0,truncated=false;
  outer: for(const path of paths){
    if(!/\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|swift|kt|php|c|h|cpp|cs)$/.test(path))continue;
    const source=textFile(repo,path);if(!source){skipped++;continue;}
    const needle=query.toLowerCase(),found=[];
    if(!source.text.toLowerCase().includes(needle))continue;
    for(const [i,line] of source.text.split(/\r?\n/).entries()){
      const m=declarationPatterns.map(p=>line.match(p)).find(Boolean);
      if(m&&m[2].toLowerCase().includes(needle))found.push({path,line:i+1,name:m[2],kind:m[1],provenance:'declaration-regex'});
    }
    if(isScript(path))for(const {name,line} of scanScript(source.text).methods){
      if(name.toLowerCase().includes(needle))found.push({path,line,name,kind:'method',provenance:'declaration-regex'});
    }
    for(const match of found.sort((a,b)=>a.line-b.line)){
      if(matches.length>=limit){truncated=true;break outer;}
      matches.push(match);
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
// One pass over the edges, keeping graph order so the stable path sort breaks ties as before.
// Pass "only" to collect a single node when nothing else will be expanded.
function incidentEdges(graph,direction,only){
  const incident=new Map();
  const wanted=node=>only===undefined||node===only;
  const add=(node,entry)=>{
    const list=incident.get(node);
    if(list)list.push(entry);else incident.set(node,[entry]);
  };
  for(const edge of graph.edges){
    if(direction!=='in'&&wanted(edge.from))add(edge.from,{path:edge.to,relationship:'imports',provenance:edge.provenance});
    if(direction!=='out'&&wanted(edge.to))add(edge.to,{path:edge.from,relationship:'imported-by',provenance:edge.provenance});
  }
  return incident;
}
export function neighbors(graph,path,{depth=1,direction='both',limit=30}={}){
  if(!['in','out','both'].includes(direction))throw Error('Invalid direction');
  if(!graph.nodes.some(n=>n.path===path))return {matches:[],known:false,truncated:false};
  const seen=new Set([path]),matches=[],queue=[{path,distance:0}];
  let incident;
  while(queue.length){
    const current=queue.shift();
    if(current.distance>=depth)continue;
    incident??=incidentEdges(graph,direction,depth<=1?path:undefined);
    const edges=incident.get(current.path)??[];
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

const READ_UNITS=1000;
// column is 1-based; offsets are 0-based. Both are UTF-16 code units of the original line.
// A column past the end of a line yields that line's last window and a null columnOffset.
function readWindow(line,column){
  const target=column-1;
  let start=0,end=Math.min(line.length,READ_UNITS);
  if(line.length>READ_UNITS){
    start=Math.max(0,Math.min(target-READ_UNITS/2,line.length-READ_UNITS));
    end=start+READ_UNITS;
    // Do not cut a surrogate pair at either edge.
    if(start>0&&line.codePointAt(start-1)>0xffff)start++;
    if(line.codePointAt(end-1)>0xffff)end--;
  }
  return {text:line.slice(start,end),clipped:start>0||end<line.length,textStart:start,textEnd:end,lineLength:line.length,columnOffset:target<line.length?target-start:null,units:'utf16-code-units'};
}
export function readRange(repo,path,start=1,count=80,column){
  const source=textFile(repo,path);
  if(!source)throw Error('File missing, binary, outside repository, or over 512 KiB; native tools remain available');
  const all=source.text.split(/\r?\n/),lines=[];
  let bytes=0,clipped=false;
  for(let i=start-1;i<all.length&&lines.length<count;i++){
    const view=column===undefined?{text:all[i].slice(0,READ_UNITS),clipped:all[i].length>READ_UNITS}:readWindow(all[i],column);
    const size=Buffer.byteLength(view.text);
    if(bytes+size>16000){clipped=true;break;}
    bytes+=size;
    lines.push({line:i+1,...view});
    if(view.clipped)clipped=true;
  }
  return {path,sha256:source.digest,start,totalLines:all.length,lines,truncated:clipped||start-1+lines.length<all.length};
}
// One file, same eligibility as read. Parsers cannot prove absence, so finding nothing is known:false.
export function outline(repo,path,{limit=30,backend='auto',locals=false}={}){
  const source=textFile(repo,path);
  if(!source)throw Error('File missing, binary, outside repository, or over 512 KiB; native tools remain available');
  // Filter before limiting, so omitted locals do not use up the limit.
  const found=symbols(repo,[path],'',{limit:Number.MAX_SAFE_INTEGER,backend});
  const script=!locals&&isScript(path)?scanScript(source.text):null;
  const listed=script?found.matches.filter(m=>!script.local(script.offsetOf(m.line,m.name))):found.matches;
  const omittedLocals=found.matches.length-listed.length;
  const matches=[];
  let bytes=0,truncated=found.truncated||listed.length>limit;
  for(const {line,name,kind,end,scope} of listed.slice(0,limit)){
    const entry={line,end,kind,name:name.slice(0,200),scope:scope?.slice(0,200),clipped:name.length>200||scope?.length>200||undefined};
    bytes+=Buffer.byteLength(JSON.stringify(entry));
    if(bytes>16000){truncated=true;break;}
    matches.push(entry);
  }
  return {path,sha256:source.digest,totalLines:source.text.split(/\r?\n/).length,backend:found.backend,known:matches.length>0,matches,truncated,
    ...(script?{omittedLocals,localsNote:'Function-local declarations are omitted (brace heuristic); use symbols or read to see them.'}
      :locals?{}:{localsNote:'Function-local declarations are not filtered for this file type.'}),
    ...(matches.length?{}:{note:'No declarations recognized by this backend; this does not show the file has none. Use search or read.'})};
}
const isTest=p=>/(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)|(?:[._-](?:test|spec)\.[^/]+$)|(?:^|\/)test_[^/]+$/.test(p);
const stem=p=>p.split('/').at(-1).replace(/\.[^.]+$/,'').replace(/(?:[._-](?:test|spec))$|^test_/g,'');
export function relatedTests(graph,paths,path,{limit=30,depth=2}={}){
  const ranks=new Map();
  const neighborhood=neighbors(graph,path,{depth,limit:100});
  for(const edge of neighborhood.matches){
    if(isTest(edge.path)&&paths.includes(edge.path))ranks.set(edge.path,{path:edge.path,reason:'import-neighborhood',distance:edge.distance,score:100-edge.distance,provenance:'snapshot-import-heuristic'});
  }
  for(const p of paths){
    if(p===path||!isTest(p)||ranks.has(p))continue;
    if(stem(p)===stem(path))ranks.set(p,{path:p,reason:'matching-basename',score:50,provenance:'filename-heuristic'});
  }
  const matches=[...ranks.values()].sort((a,b)=>b.score-a.score||order(a.path,b.path));
  // Tests past the traversal cap are never ranked, so a capped neighborhood is truncation too.
  const neighborhoodTruncated=neighborhood.truncated,limitTruncated=matches.length>limit;
  return {matches:matches.slice(0,limit),truncated:neighborhoodTruncated||limitTruncated,neighborhoodTruncated,limitTruncated,note:'Candidates only; not a coverage map or replacement for required checks.'};
}
const evidenceKinds=['finding','decision','invariant','constraint','observation'];
const relations=['supports','contradicts','supersedes','depends_on','related_to'];

function openDb(path){
  const db=new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  return db;
}
export function initializeContext({repo,runRoot,dataRoot,id,sourceRepo,base,graph,focus,view,checks=[]}){
  const knowledgeRoot=join(dataRoot,'knowledge');
  mkdirSync(knowledgeRoot,{recursive:true,mode:0o700});
  const projectKey=hash(realpathSync(sourceRepo));
  const metadata={repo,runRoot,dataRoot,id,base,projectKey,knowledgeRoot,view,checks};
  writeFileSync(join(runRoot,'context-session.json'),JSON.stringify(metadata),{mode:0o600});
  writeFileSync(join(runRoot,'context-graph.json'),JSON.stringify(graph));
  const db=openDb(join(runRoot,'context.sqlite'));
  try{
    db.exec('CREATE TABLE IF NOT EXISTS focus(path TEXT PRIMARY KEY);');
    for(const {path} of focus?.files||[])db.prepare('INSERT OR IGNORE INTO focus VALUES(?)').run(path);
  }finally{db.close();}
  if(view)initializeProjection(metadata,(focus?.files||[]).map(f=>f.path));
  return join(runRoot,'context-session.json');
}
export function contextOperation(meta,action,args={}){
  const repo=meta.repo;
  const db=openDb(join(meta.runRoot,'context.sqlite'));
  let knowledge;
  try{
    const synced=syncProjection(meta);
    if(synced&&(synced.changed.length||synced.refreshed.length)){const store=new Store(meta.dataRoot);try{store.event(meta.id,'projection.sync',synced);}finally{store.close();}}
    const graph=JSON.parse(readFileSync(join(meta.runRoot,'context-graph.json'),'utf8'));
    const all=livePaths(repo);
    if(synced)for(const path of synced.changed)if(all.includes(path))db.prepare('INSERT OR IGNORE INTO focus VALUES(?)').run(path);
    const focused=db.prepare('SELECT path FROM focus ORDER BY path').all().map(x=>x.path).filter(p=>all.includes(p));
    db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);');
    const unrestricted=(!meta.view&&!focused.length)||db.prepare("SELECT value FROM settings WHERE key='scope'").get()?.value==='all';
    const selected=args.all||unrestricted?all:focused;
    const scope=args.all||unrestricted?'all':'focused';
    const limit=int(args.limit,30,1,100);
    const depth=int(args.depth,1,1,4);
    switch(action){
      case 'focus':return {files:focused.slice(0,limit),focusSize:focused.length,total:all.length,defaultScope:unrestricted?'all':'focused',expandable:true,projected:!!meta.view,truncated:focused.length>limit};
      case 'check-log':{
        const id=required(args.query,'log ID');
        if(!/^[a-f0-9-]{36}$/.test(id))throw Error('Invalid log ID');
        const rows=JSON.parse(readFileSync(join(meta.runRoot,'feedback-'+id+'.json'),'utf8'));
        const start=int(args.start,1,1,1000000);
        return {totalLines:rows.length,start,lines:rows.slice(start-1,start-1+limit).map(r=>({...r,line:r.line.slice(0,400)})),truncated:start-1+limit<rows.length};
      }
      case 'files':{
        const q=String(args.query||'').toLowerCase();
        const matches=selected.filter(p=>p.toLowerCase().includes(q));
        return {scope,matches:matches.slice(0,limit),truncated:matches.length>limit,total:matches.length};
      }
      case 'search':
      case 'refs':{
        // A path names a file or directory and reaches outside the focus, like read.
        const under=args.path===undefined?null:required(args.path,'path').replace(/\/+$/,'');
        const candidates=under===null?selected:all.filter(p=>p===under||p.startsWith(under+'/'));
        return {scope:under===null?scope:'path',...searchFiles(repo,candidates,required(args.query,'query'),{limit,word:action==='refs'})};
      }
      case 'symbols':return {scope,...symbols(repo,selected,String(args.query||''),{limit,backend:args.backend||'auto'})};
      case 'read':return readRange(repo,required(args.path,'path'),int(args.start,1,1,1000000),int(args.lines,80,1,200),int(args.column,undefined,1,1000000));
      case 'outline':return outline(repo,required(args.path,'path'),{limit,backend:args.backend||'auto',locals:args.locals===true});
      case 'symbol':{
        const query=required(args.query,'query');
        const candidates=args.path?all.filter(p=>p===args.path):selected;
        const result=symbols(repo,candidates,query,{limit:100,backend:args.backend||'auto'});
        const exact=result.matches.filter(s=>s.name===query);
        if(exact.length!==1||result.truncated)return {scope,backend:result.backend,matches:(exact.length?exact:result.matches).slice(0,limit),ambiguous:exact.length>1||result.truncated,note:'Specify path or broaden search if needed; declarations are not resolved symbol IDs.'};
        const hit=exact[0];
        const count=int(args.lines,hit.end>=hit.line?Math.min(120,hit.end-hit.line+1):40,1,200);
        return {scope,backend:result.backend,matches:[hit],excerpt:readRange(repo,hit.path,hit.line,count),note:hit.end>=hit.line?'Declaration extent from Ctags, bounded excerpt.':'Excerpt begins at heuristic declaration; full symbol extent unknown.'};
      }
      case 'tests':return {graphRevision:meta.base,...relatedTests(graph,all,required(args.path,'path'),{depth,limit})};
      case 'neighbors':return {graphRevision:meta.base,graphKind:'snapshot-import-heuristic',...neighbors(graph,required(args.path,'path'),{depth,direction:args.direction||'both',limit})};
      case 'expand':{
        const target=required(args.path,'path');
        const prefix=target.replace(/\/$/,'');
        const matches=target==='*'?all:all.filter(p=>p===prefix||p.startsWith(prefix+'/'));
        if(!matches.length)throw Error('No matching files; try files with all=true');
        if(unrestricted||target==='*'){
          const projection=expandProjection(meta,all);
          db.prepare("INSERT OR REPLACE INTO settings VALUES('scope','all')").run();
          return {added:unrestricted?0:all.length-focused.length,focusSize:all.length,eligible:all.length,defaultScope:'all',preview:all.slice(0,limit),projection};
        }
        const linked=graph.nodes.some(n=>n.path===target)?neighbors(graph,target,{depth,limit}).matches.map(n=>n.path):[];
        const expanded=[...new Set([...matches,...linked])].filter(p=>all.includes(p));
        const projection=expandProjection(meta,expanded);
        db.exec('BEGIN IMMEDIATE');
        try{for(const path of expanded)db.prepare('INSERT OR IGNORE INTO focus VALUES(?)').run(path);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
        const n=db.prepare('SELECT count(*) AS n FROM focus').get().n;
        return {added:expanded.filter(p=>!focused.includes(p)).length,focusSize:n,eligible:all.length,preview:expanded.slice(0,limit),projection};
      }
      case 'evidence':
      case 'remember':
      case 'link':
      case 'links':{
        knowledge=openDb(join(meta.knowledgeRoot,meta.projectKey+'.sqlite'));
        knowledge.exec('CREATE TABLE IF NOT EXISTS evidence(id TEXT PRIMARY KEY, statement TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, base TEXT NOT NULL, run TEXT NOT NULL, created TEXT NOT NULL);');
        knowledge.exec('CREATE TABLE IF NOT EXISTS evidence_meta(id TEXT PRIMARY KEY, kind TEXT NOT NULL); CREATE TABLE IF NOT EXISTS evidence_links(from_id TEXT NOT NULL,to_id TEXT NOT NULL,relation TEXT NOT NULL,run TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(from_id,to_id,relation));');
        if(action==='link'){
          const from=required(args.from,'from'),to=required(args.to,'to'),relation=required(args.relation,'relation');
          if(from===to||!relations.includes(relation))throw Error('Invalid evidence relationship');
          const exists=knowledge.prepare('SELECT id FROM evidence WHERE id=?');
          if(!exists.get(from)||!exists.get(to))throw Error('Both claim IDs must exist in this project');
          knowledge.prepare('INSERT OR IGNORE INTO evidence_links VALUES(?,?,?,?,?)').run(from,to,relation,meta.id,new Date().toISOString());
          return {from,to,relation,status:'proposed'};
        }
        if(action==='links'){
          const id=required(args.query,'claim ID');
          const rows=knowledge.prepare('SELECT * FROM evidence_links WHERE from_id=? OR to_id=? ORDER BY from_id,to_id,relation LIMIT ?').all(id,id,limit+1);
          return {matches:rows.slice(0,limit).map(r=>({...r,status:'proposed'})),truncated:rows.length>limit};
        }
        if(action==='remember'){
          const statement=required(args.statement,'statement');
          const path=required(args.path,'path'), source=textFile(repo,path);
          if(!source)throw Error('Evidence must cite a readable repository file');
          const kind=args.kind||'finding';
          if(!evidenceKinds.includes(kind))throw Error('Invalid evidence kind');
          const id=hash(JSON.stringify(kind==='finding'?[statement,path,source.digest]:[statement,path,source.digest,kind]));
          knowledge.prepare('INSERT OR IGNORE INTO evidence VALUES(?,?,?,?,?,?,?)').run(id,statement,path,source.digest,meta.base,meta.id,new Date().toISOString());
          knowledge.prepare('INSERT OR IGNORE INTO evidence_meta VALUES(?,?)').run(id,kind);
          return {id,path,kind,sha256:source.digest,status:'proposed',note:'Recorded claim, not independently verified'};
        }
        const q=String(args.query||'').toLowerCase();
        if(args.kind&&!evidenceKinds.includes(args.kind))throw Error('Invalid evidence kind');
        const rows=knowledge.prepare("SELECT e.*,COALESCE(m.kind,'finding') AS kind FROM evidence e LEFT JOIN evidence_meta m ON e.id=m.id ORDER BY e.created DESC,e.id").all().filter(r=>(!args.kind||r.kind===args.kind)&&(!q||r.statement.toLowerCase().includes(q)||r.path.toLowerCase().includes(q)));
        return {matches:rows.slice(0,limit).map(r=>({...r,status:'proposed',sourceState:textFile(repo,r.path)?.digest===r.sha256?'unchanged':'stale-or-missing'})),truncated:rows.length>limit};
      }
      default:throw Error('Unknown context action: '+action);
    }
  }finally{knowledge?.close();db.close();}
}
// Output boundary encoding. A list of records becomes {fields,each,rows}: "each" holds the values shared
// by every record, each row lists the "fields" values in order, and a trailing object in a row holds the
// keys that only some records have. Lists that would not get shorter are left as they are.
function packList(list){
  if(!Array.isArray(list)||list.length<2||!list.every(x=>x&&typeof x==='object'&&!Array.isArray(x)))return list;
  const items=JSON.parse(JSON.stringify(list));
  const common=[...new Set(items.flatMap(Object.keys))].filter(k=>items.every(x=>Object.hasOwn(x,k)));
  const shared=common.filter(k=>items.every(x=>JSON.stringify(x[k])===JSON.stringify(items[0][k])));
  const fields=common.filter(k=>!shared.includes(k));
  const rows=items.map(x=>{
    const rest=Object.entries(x).filter(([k])=>!common.includes(k));
    return [...fields.map(k=>x[k]),...(rest.length?[Object.fromEntries(rest)]:[])];
  });
  const packed={fields,...(shared.length?{each:Object.fromEntries(shared.map(k=>[k,items[0][k]]))}:{}),rows};
  return JSON.stringify(packed).length<JSON.stringify(items).length?packed:list;
}
const unpackList=list=>list?.fields&&list.rows?list.rows.map(row=>({...list.each,...Object.fromEntries(list.fields.map((k,i)=>[k,row[i]])),...row[list.fields.length]})):list;
function mapLists(result,change){
  const out={...result};
  for(const key of ['matches','lines','omitted'])if(out[key]!==undefined)out[key]=change(out[key]);
  if(out.excerpt)out.excerpt=mapLists(out.excerpt,change);
  return out;
}
// outline stays in record form: docs/tools/outline-check.mjs compares its CLI output with the operation result.
export const compactResult=(action,result)=>action==='outline'?result:mapLists(result,packList);
export const expandResult=result=>mapLists(result,unpackList);

function runContext(sessionPath,action,args,encode){
  const meta=JSON.parse(readFileSync(sessionPath,'utf8'));
  const start=performance.now();
  let result,text,error;
  try{result=contextOperation(meta,action,args);if(encode)text=JSON.stringify(compactResult(action,result));return {result,text};}
  catch(e){error=e.message;throw e;}
  finally{
    const store=new Store(meta.dataRoot);
    try{store.event(meta.id,'context.tool',{action,args,backend:result?.backend??null,ms:Math.round(performance.now()-start),resultBytes:result?Buffer.byteLength(JSON.stringify(result)):0,...(text===undefined?{}:{emittedBytes:Buffer.byteLength(text)}),scope:result?.scope??null,returned:result?.matches?.length??result?.lines?.length??null,returnedPaths:[...new Set([...(result?.matches||[]).map(m=>typeof m==='string'?m:m.path),...(result?.path?[result.path]:[]),...(result?.excerpt?.path?[result.excerpt.path]:[])].filter(Boolean))],truncated:result?.truncated??null,error:error??null});}finally{store.close();}
  }
}
export const invokeContext=(sessionPath,action,args={})=>runContext(sessionPath,action,args,false).result;
// The compact JSON text that the CLI and Pi tool emit.
export const emitContext=(sessionPath,action,args={})=>runContext(sessionPath,action,args,true).text;
