import { mkdirSync,writeFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
export function demoProject(root){
  const repo=join(root,'demo-repo');
  if(!existsSync(join(repo,'.git'))){
    mkdirSync(repo,{recursive:true});
    writeFileSync(join(repo,'answer.txt'),'0\n');
    execFileSync('git',['init','-q',repo]);
    execFileSync('git',['-C',repo,'add','answer.txt']);
    execFileSync('git',['-C',repo,'-c','user.name=Factory','-c','user.email=factory@localhost','-c','core.hooksPath=/dev/null','commit','-qm','Demo baseline']);
  }
  const base=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  return {name:'Demo fixture',repo,base,demo:true,policy:{allow:['answer.txt']},checks:[{id:'answer',kind:'fileEquals',path:'answer.txt',equals:'42\n'}]};
}
