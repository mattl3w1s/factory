import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync } from 'node:fs';
import { join, posix } from 'node:path';

// Lightweight deterministic file/import index. Not a semantic call graph.
export function indexRepo(repo) {
  const paths=execFileSync('git',['-C',repo,'ls-files','-z'],{encoding:'utf8',maxBuffer:16*1024*1024}).split('\0').filter(Boolean);
  const set=new Set(paths),edges=[],nodes=[];
  // Eligible nodes use the same omission rules as before. Import resolution still
  // walks every tracked path so a missing preferred target is not replaced.
  for(const path of paths) {
    const full=join(repo,path);
    let stat;try{stat=lstatSync(full);}catch{continue;}
    if(!stat.isFile() || stat.size>256000)continue;
    nodes.push({path,bytes:stat.size});
  }
  const eligible=new Set(nodes.map(n=>n.path));
  for(const {path} of nodes) {
    if(!/\.[cm]?[jt]sx?$/.test(path))continue;
    const source=readFileSync(join(repo,path),'utf8');
    for(const m of source.matchAll(/(?:from\s*|import\s*\(\s*|import\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)){
      if(!m[1].startsWith('.'))continue;
      const base=posix.normalize(posix.join(posix.dirname(path),m[1]));
      const target=[
        base,
        base+'.js',base+'.mjs',base+'.ts',
        base+'.jsx',base+'.tsx',base+'.cjs',base+'.cts',base+'.mts',
        base+'/index.js',base+'/index.ts',
        base+'/index.mjs',base+'/index.jsx',base+'/index.tsx',
        base+'/index.cjs',base+'/index.cts',base+'/index.mts'
      ].find(p=>set.has(p));
      if(target&&eligible.has(target))edges.push({from:path,to:target,kind:'relative-import',provenance:'regex-heuristic'});
    }
  }
  return {nodes,edges};
}
// camelCase, PascalCase, acronym and underscore parts; other punctuation also separates.
function compoundTokens(text) {
  return new Set(text.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2').toLowerCase().match(/[a-z0-9]{3,}/g)||[]);
}

// Whole-word path matches always rank first. Compound-part matches only fill remaining slots.
// Each matched word counts less the more indexed paths contain it.
function lexicalHint(graph,prompt,max,{compound=true}={}) {
  const words=new Set(prompt.toLowerCase().match(/[a-z0-9_]{3,}/g)||[]);
  const parts=compound?compoundTokens(prompt):new Set();
  const indexed=graph.nodes.map(n=>({path:n.path,whole:n.path.toLowerCase().split(/[^a-z0-9_]+/),compound:[...compoundTokens(n.path)]}));
  const weigher=key=>{
    const shared=new Map();
    for(const n of indexed)for(const w of new Set(n[key]))shared.set(w,(shared.get(w)||0)+1);
    return (found,w)=>found+Math.log((indexed.length+1)/shared.get(w));
  };
  const whole=weigher('whole'),part=weigher('compound');
  const ranked=indexed.map(n=>{
    const score=n.whole.filter(w=>words.has(w)).reduce(whole,0);
    const secondary=score?0:n.compound.filter(w=>parts.has(w)).reduce(part,0);
    return {path:n.path,score,secondary};
  }).filter(x=>x.score>0||x.secondary>0).sort((a,b)=>b.score-a.score||b.secondary-a.secondary||a.path.localeCompare(b.path)).slice(0,max);
  return ranked.map(n=>n.path);
}

// Full tracked paths named as whole tokens, in prompt order, and the prompt without those spans.
// A leading ./ is accepted. A slash or dot is required so that a bare word is not read as a path.
// Exact-case spans are claimed first, so paths that differ only in case are not swapped.
function namedPaths(graph,prompt) {
  const query=prompt.toLowerCase(),found=new Map();
  let rest=prompt;
  const candidates=graph.nodes.map(n=>n.path).filter(p=>/[./]/.test(p)&&query.includes(p.toLowerCase())).sort((a,b)=>b.length-a.length||a.localeCompare(b));
  for(const flags of ['gu','giu'])for(const path of candidates){
    const literal=path.replace(/[.*+?^${}()|[\]\\\/]/g,'\\$&');
    const span=new RegExp(`(?<![\\p{L}\\p{N}_\\-./])(?:\\./)?${literal}(?![\\p{L}\\p{N}_\\-/]|\\.[\\p{L}\\p{N}_])`,flags);
    // Search what is left, so a shorter path is not found again inside a longer named one.
    const at=rest.search(span);
    if(at<0)continue;
    found.set(path,Math.min(at,found.get(path)??at));
    rest=rest.replace(span,match=>' '.repeat(match.length));
  }
  return {paths:[...found].sort((a,b)=>a[1]-b[1]||a[0].localeCompare(b[0])).map(f=>f[0]),rest};
}

// Named paths come first. Their directory and extension tokens do not score other files.
// Their one-hop import neighbors are kept as candidates: up to half of the open slots go to
// files they import before the remaining words are ranked; importers only fill what is left.
export function contextHint(graph,prompt,max=12,options={}) {
  const {paths,rest}=namedPaths(graph,prompt);
  if(!paths.length)return lexicalHint(graph,prompt,max,options);
  const named=new Set(paths),tracked=new Set(graph.nodes.map(n=>n.path));
  const neighbors=(near,far)=>[...new Set(paths.flatMap(path=>(graph.edges||[]).filter(e=>e[near]===path).map(e=>e[far]).sort()))]
    .filter(path=>tracked.has(path)&&!named.has(path));
  const imports=neighbors('from','to'),share=Math.ceil(Math.max(0,max-paths.length)/2);
  const others=lexicalHint({nodes:graph.nodes.filter(n=>!named.has(n.path))},rest,max,options);
  return [...new Set([...paths,...imports.slice(0,share),...others,...imports.slice(share),...neighbors('to','from')])].slice(0,max);
}

// Focus is a working-set recommendation, never an access or write policy.
// Start with lexical seeds, then include direct graph neighbors. No model calls.
export function focusPlan(graph,prompt,{maxFiles=8,maxSeeds=5}={}) {
  if(!Number.isInteger(maxFiles)||maxFiles<1||!Number.isInteger(maxSeeds)||maxSeeds<1)throw Error('Invalid focus limits');
  const paths=new Set(graph.nodes.map(n=>n.path));
  const query=prompt.toLowerCase();
  const explicit=[...paths].filter(p=>query.includes(p.toLowerCase())).sort((a,b)=>b.length-a.length||a.localeCompare(b));
  // An explicitly named path keeps its original seed set.
  const seeds=[...new Set([...explicit,...lexicalHint(graph,prompt,maxSeeds,{compound:!explicit.length})])].slice(0,Math.min(maxSeeds,maxFiles));
  const selected=new Map(seeds.map(path=>[path,{path,reason:'task-match'}]));
  for(const seed of seeds){
    const neighbors=new Set();
    for(const edge of graph.edges||[]){
      if(edge.from===seed&&paths.has(edge.to))neighbors.add(edge.to);
      if(edge.to===seed&&paths.has(edge.from))neighbors.add(edge.from);
    }
    for(const path of [...neighbors].sort()){
      if(selected.size>=maxFiles)break;
      if(!selected.has(path))selected.set(path,{path,reason:'direct-neighbor',of:seed});
    }
  }
  return {strategy:'lexical-seeds-one-hop-v2',files:[...selected.values()],indexedFiles:paths.size,maxFiles,maxSeeds,expandable:true};
}
