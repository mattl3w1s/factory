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
  read PATH [--start 1 --lines 80]   line-numbered live source
  neighbors PATH [--depth 2 --direction both]
  expand PATH|DIR|* [--depth 1]      broaden working set
  evidence [query]                   proposed claims with freshness
  remember PATH STATEMENT            propose evidence-backed claim
  --limit N (default 30)             bounded results
  --backend regex                    deterministic fallback symbols
Read/search outside the focus freely; native tools remain available.`);
}else{
  try{
    const {values,positionals}=parseArgs({args:process.argv.slice(3),allowPositionals:true,options:{all:{type:'boolean'},limit:{type:'string'},start:{type:'string'},lines:{type:'string'},depth:{type:'string'},direction:{type:'string'},backend:{type:'string'}}});
    const [first,...rest]=positionals;
    const args={...values};
    if(['read','neighbors','expand','remember'].includes(action))args.path=first;else args.query=positionals.join(' ');
    if(action==='remember')args.statement=rest.join(' ');
    if(!process.env.FACTORY_CONTEXT_SESSION)throw Error('No active context session; launch Factory with context mode tools');
    console.log(JSON.stringify(invokeContext(process.env.FACTORY_CONTEXT_SESSION,action,args),null,2));
  }catch(e){console.error(e.message);process.exitCode=1;}
}
