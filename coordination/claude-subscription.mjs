#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const overrides = ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_OAUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'];
function cleanEnv(source) {
  const env={...source};
  for(const key of overrides) delete env[key];
  return env;
}
function validAuth(status) {
  return status?.loggedIn===true && status.authMethod==='claude.ai' &&
    status.apiProvider==='firstParty' && ['pro','max','ultra'].includes(String(status.subscriptionType).toLowerCase());
}
function selfTest() {
  const good={loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'};
  assert.equal(validAuth(good),true);
  assert.equal(validAuth({...good,subscriptionType:null}),false);
  assert.equal(validAuth({...good,authMethod:'api_key'}),false);
  assert.equal(validAuth({...good,authMethod:'oauth_token'}),false);
  assert.equal(validAuth({...good,apiProvider:'bedrock'}),false);
  assert.equal(validAuth({...good,loggedIn:false}),false);
  assert.deepEqual(cleanEnv({HOME:'/example',ANTHROPIC_API_KEY:'fake',CLAUDE_CODE_OAUTH_TOKEN:'fake',ANTHROPIC_BASE_URL:'fake'}),{HOME:'/example'});
  console.log('Claude subscription preflight: 7 checks passed');
}
function main(){
  const args=process.argv.slice(2);
  if(args.length===1 && args[0]==='--self-test')return selfTest();
  const env=cleanEnv(process.env);
  const bin=env.FACTORY_CLAUDE_REAL_BIN||'claude';
  if(args.length===1 && args[0]==='--version'){
    const v=spawnSync(bin,args,{env,stdio:'inherit'});process.exitCode=v.status??1;return;
  }
  if(env.FACTORY_CLAUDE_PLAN_ONLY!=='1') throw Error('Confirm paid extra usage is disabled in your Claude account, then set FACTORY_CLAUDE_PLAN_ONLY=1.');
  const r=spawnSync(bin,['auth','status'],{env,encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
  let status;
  try{status=JSON.parse(r.stdout??'');}catch{}
  if(r.status!==0||!validAuth(status)) throw Error('Claude subscription preflight failed: sign in through the official Claude Code CLI; first-party Pro/Max/Ultra subscription must be reported. No inference invoked.');
  if(args.length===1 && args[0]==='--check') {
    console.log(JSON.stringify({ready:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:String(status.subscriptionType).toLowerCase(),extraUsage:'operator-confirmed-disabled-not-independently-verified'}));return;
  }
  if(!args.includes('-p')&&!args.includes('--print')) throw Error('Wrapper only supports headless Claude Code invocation.');
  // Never output the authentication response: it can contain personal/account metadata.
  const out=spawnSync(bin,args,{env,stdio:'inherit'});
  process.exitCode=out.status??1;
}
try{main()}catch(e){console.error(e.message);process.exitCode=1;}
