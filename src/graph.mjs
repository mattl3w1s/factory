import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync } from 'node:fs';
import { join, posix } from 'node:path';

// Lightweight deterministic file/import index. Not a semantic call graph.
export function indexRepo(repo) {
  const paths=execFileSync('git',['-C',repo,'ls-files','-z'],{encoding:'utf8',maxBuffer:16*1024*1024}).split('\0').filter(Boolean);
  const set=new Set(paths),edges=[],nodes=[];
  for(const path of paths) {
    const full=join(repo,path);
    let stat;try{stat=lstatSync(full);}catch{continue;}
    if(!stat.isFile() || stat.size>256000)continue;
    nodes.push({path,bytes:stat.size});
    if(!/\.[cm]?[jt]sx?$/.test(path))continue;
    const source=readFileSync(full,'utf8');
    for(const m of source.matchAll(/(?:from\s*|import\s*\(\s*|import\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)){
      if(!m[1].startsWith('.'))continue;
      const base=posix.normalize(posix.join(posix.dirname(path),m[1]));
      const target=[base,base+'.js',base+'.mjs',base+'.ts',base+'/index.js',base+'/index.ts'].find(p=>set.has(p));
      if(target)edges.push({from:path,to:target,kind:'relative-import',provenance:'regex-heuristic'});
    }
  }
  return {nodes,edges};
}
export function contextHint(graph,prompt,max=12) {
  const words=new Set(prompt.toLowerCase().match(/[a-z0-9_]{3,}/g)||[]);
  const ranked=graph.nodes.map(n=>({path:n.path,score:n.path.toLowerCase().split(/[^a-z0-9_]+/).filter(w=>words.has(w)).length})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)).slice(0,max);
  return ranked.map(n=>n.path);
}
