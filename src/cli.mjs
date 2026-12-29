import { resolve,join } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync,writeFileSync,mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { Store } from './store.mjs';
import { Kernel,loadProject } from './kernel.mjs';
import { demoProject } from './demo.mjs';
import { createDashboard } from './server.mjs';
import { benchmark } from './benchmark.mjs';
const command=process.argv[2]||'help';
const {values}=parseArgs({args:process.argv.slice(3),options:{repo:{type:'string'},config:{type:'string'},data:{type:'string'},port:{type:'string',default:'7310'},suite:{type:'string'},out:{type:'string'},adapter:{type:'string',default:'pi'},model:{type:'string'},prompt:{type:'string'},context:{type:'string',default:'minimal'},'focus-limit':{type:'string',default:'8'},timeout:{type:'string',default:'300'}},allowPositionals:false});
function help(){console.log(`Factory (local only)
  node src/cli.mjs serve [--repo PATH --config PATH] [--port 7310]
  node src/cli.mjs demo [--data PATH]
  node src/cli.mjs run --repo PATH [--adapter pi|claude|cursor] --prompt TEXT [--context projected --focus-limit 8] [--context minimal|graph|focused|tools]
  node src/cli.mjs benchmark [--repo PATH --config PATH --suite PATH --out PATH]
  node src/cli.mjs doctor
  Native runs are reviewed by a second session; set "review": false in the project config to turn it off.
  --data defaults to ~/.local/share/factory. No credentials stored by Factory.
  Native clients require FACTORY_TRUST_NATIVE=1 (trusted host execution, NOT sandboxed).`);}
async function main(){
  if(command==='help'){help();return;}
  if(command==='doctor'){
    for(const [name,bin,args] of [['git','git',['--version']],['ctags',process.env.FACTORY_CTAGS_BIN||'ctags',['--version']],['docker','docker',['--version']],['pi',process.env.FACTORY_PI_BIN||'pi',['--version']],['claude',process.env.FACTORY_CLAUDE_BIN||'claude',['--version']],['cursor',process.env.FACTORY_CURSOR_BIN||'agent',['--version']]]){
      const p=spawnSync(bin,args,{encoding:'utf8',timeout:5000});console.log(name+': '+(p.status===0?(p.stdout||p.stderr).trim().slice(0,200):'unavailable (optional except git)'));
    }
    console.log('Native trust: '+(process.env.FACTORY_TRUST_NATIVE==='1'?'enabled':'disabled'));return;
  }
  const root=resolve(values.data||process.env.FACTORY_DATA||join(homedir(),'.local','share','factory'));
  const store=new Store(root);
  const project=values.repo?loadProject(values.repo,values.config):demoProject(root);
  const kernel=new Kernel(store,project);
  if(command==='serve'){
    const port=Number(values.port);if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid port');
    // A restart cannot safely resume an opaque native CLI run.
    const server=createDashboard(kernel,{port});
    // Reconcile only once the port is ours: a second `serve` must not mark a live run interrupted.
    server.listen(port,'127.0.0.1',()=>{
      for(const r of store.list())if(['queued','running','verifying'].includes(r.status))store.status(r.id,'interrupted',{reason:'Server restarted; inspect any remaining native processes'});
      console.log('Factory: http://127.0.0.1:'+port+' ('+project.name+')');
    });
    const stop=()=>kernel.shutdown().then(()=>{server.close();server.closeAllConnections();store.close();process.exit(0);});
    let stopping;
    for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,()=>stopping??=stop());
    return;
  }
  // `on`, not `once`: a second Ctrl-C must not skip cleanup.
  for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,()=>{process.exitCode=1;kernel.shutdown();});
  try{
    if(command==='demo'||command==='run'){
      const spec=command==='demo'?{prompt:'Set answer.txt to 42 and preserve newline',adapter:'mock',context:'graph'}:{prompt:values.prompt,adapter:values.adapter,model:values.model,context:values.context,focusLimit:Number(values['focus-limit']),timeoutMs:Number(values.timeout)*1000};
      const {id,done}=kernel.submit(spec);await done;const result=store.get(id);console.log(JSON.stringify(result,null,2));
      // Kept off stdout, which stays a single JSON document.
      const review=result.result?.review;
      if(review)console.error(['Review: '+(review.verdict??'none ('+review.reason+')')+' · '+review.adapter+' '+(review.model??'default model'),...review.findings.map(f=>'- '+f.replace(/[\u0000-\u001f\u007f-\u009f]/g,' '))].join('\n'));
      if(result.status!=='verified')process.exitCode=1;
    }else if(command==='benchmark'){
      const suite=values.suite?JSON.parse(readFileSync(values.suite,'utf8')):{tasks:[{id:'demo-answer',prompt:'Set answer.txt to 42 followed by a newline'}],variants:[{id:'minimal',adapter:'mock',context:'minimal'},{id:'graph',adapter:'mock',context:'graph'},{id:'focused',adapter:'mock',context:'focused'},{id:'tools',adapter:'mock',context:'tools'}],repeats:2};
      const result=await benchmark(kernel,suite);const out=resolve(values.out||join(root,'benchmark-'+Date.now()+'.json'));mkdirSync(resolve(out,'..'),{recursive:true});writeFileSync(out,JSON.stringify(result,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(result.summary,null,2));console.log('Report: '+out);
    }else{help();process.exitCode=1;}
  }finally{store.close();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
