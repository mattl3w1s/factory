import { mkdirSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const device=process.argv[2];
if(!device||!/^[A-Za-z0-9_-]{1,48}$/.test(device)) {
  console.error('Usage: node coordination/secrets/bootstrap.mjs opaque-device-id');process.exit(2);
}
function fail(msg){throw Error(msg);}
function check(path,kind,mode) {
  const st=lstatSync(path);
  if(st.isSymbolicLink()||!(kind==='directory'?st.isDirectory():st.isFile())) fail('Unexpected path type; stop.');
  if(typeof process.getuid==='function'&&st.uid!==process.getuid()) fail('Unexpected owner; stop.');
  if((st.mode&0o777)!==mode) fail('Insecure permissions; stop and correct locally.');
  if(kind==='file'&&st.nlink!==1) fail('Identity must have exactly one hard link.');
}
function age(args) {
  const r=spawnSync('age-keygen',args,{encoding:'utf8',timeout:30000,maxBuffer:65536});
  if(r.status!==0) fail('age-keygen failed; verify official age installation and local permissions. Output suppressed.');
  return r.stdout.trim();
}
try {
  process.umask(0o077);
  const home=realpathSync(homedir());
  // Reject symlink components; keep secret outside every source worktree.
  let dir=home;
  for(const part of ['.config','factory','age']) {
    dir=join(dir,part);
    try { mkdirSync(dir,{mode:0o700}); } catch(e) {if(e.code!=='EEXIST')throw e;}
    const st=lstatSync(dir);
    if(st.isSymbolicLink()||!st.isDirectory()||typeof process.getuid==='function'&&st.uid!==process.getuid()) fail('Unexpected identity directory; stop.');
  }
  check(dir,'directory',0o700);
  const identity=join(dir,'identity.txt');
  let exists=true;
  try { lstatSync(identity); } catch(e) {if(e.code==='ENOENT')exists=false;else throw e;}
  if(!exists) age(['-o',identity]); // age-keygen refuses an existing output file.
  check(identity,'file',0o600);
  const recipient=age(['-y',identity]);
  if(!/^age1[0-9a-z]+$/.test(recipient)) fail('Unexpected public recipient format; stop.');
  const fingerprint=createHash('sha256').update(recipient+'\n').digest('hex');
  console.log(JSON.stringify({device_id:device,recipient,sha256:fingerprint,status:'pending_verification',observed_at:new Date().toISOString()},null,2));
} catch(e) {
  // Never forward child stderr, key material or paths to agent logs.
  console.error(e.code?'Identity bootstrap failed; inspect local installation and permissions.':e.message);
  process.exitCode=1;
}
