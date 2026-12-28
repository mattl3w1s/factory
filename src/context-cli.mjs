import { parseArgs } from 'node:util';
import { invokeContext } from './context.mjs';

const action=process.argv[2];
if(!action||action==='help'||action==='--help'){
  console.log(`Factory context tools (inside an enabled Factory run)
  focus                              current working set
  files [query] [--all]              list matching paths
  search QUERY [--all]               literal content search
  refs IDENTIFIER [--all]            lexical references (not resolved)
  symbols [NAME] [--all]             declaration locations
  symbol NAME [--path PATH --all]    inspect exact declaration or list ambiguities
  outline PATH                       declarations with line numbers in one file
  tests PATH [--depth 1]             candidate related tests (heuristic)
  read PATH [--start 1 --lines 80]   line-numbered live source
    [--column N]                     window long lines around 1-based column (UTF-16 units)
  neighbors PATH [--depth 1 --direction both]
  expand PATH|DIR|* [--depth 1]      broaden working set
  check [ID|*]                       run configured checks on the full candidate
  check-log LOG_ID [--start 1]       retrieve bounded diagnostic output
  evidence [query]                   proposed claims with freshness
  remember PATH STATEMENT [--kind finding|decision|invariant|constraint|observation]
  link FROM RELATION TO              relate two claims (supports, contradicts, supersedes, depends_on, related_to)
  links CLAIM_ID                     list incident relationships
  --limit N (default 30)             bounded results
  --backend regex                    deterministic fallback symbols
Read/search outside the focus freely; native tools remain available.`);
}else{
  try{
    const {values,positionals}=parseArgs({args:process.argv.slice(3),allowPositionals:true,options:{all:{type:'boolean'},limit:{type:'string'},start:{type:'string'},lines:{type:'string'},column:{type:'string'},depth:{type:'string'},direction:{type:'string'},backend:{type:'string'},path:{type:'string'},kind:{type:'string'}}});
    const [first,...rest]=positionals;
    const args={...values};
    if(['read','outline','neighbors','expand','remember','tests'].includes(action))args.path=first;else args.query=positionals.join(' ');
    if(action==='remember')args.statement=rest.join(' ');
    if(action==='link'){args.from=first;args.relation=rest[0];args.to=rest[1];}
    if(!process.env.FACTORY_CONTEXT_SESSION)throw Error('No active context session; launch Factory with context mode tools or projected');
    const session=process.env.FACTORY_CONTEXT_SESSION;
    const result=action==='check'?await (await import('./context-check.mjs')).invokeContextCheck(session,args.query):invokeContext(session,action,args);
    console.log(JSON.stringify(result));
  }catch(e){console.error(e.message);process.exitCode=1;}
}
