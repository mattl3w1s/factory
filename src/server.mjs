import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { queueReader } from './queue-view.mjs';

const html=readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
const script=readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
const style=readFileSync(new URL('../web/style.css',import.meta.url),'utf8');
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// publicHost allows one extra hostname, served through an authenticating proxy
// (see docs/remote-dashboard.md). It is view-only unless remoteSubmit is set.
// The server itself does not authenticate anyone: never set it without that proxy.
export function createDashboard(kernel,{port=7310,publicHost=process.env.FACTORY_PUBLIC_HOST,remoteSubmit=process.env.FACTORY_REMOTE_SUBMIT==='1'}={}){
  if(publicHost&&!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(publicHost))throw Error('Invalid public host');
  const token=randomBytes(32).toString('hex');
  const {store,project}=kernel;
  const readQueue=queueReader(project.repo);
  const server=createServer(async(req,res)=>{
    const send=(code,body,type='application/json; charset=utf-8')=>{
      res.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",'Referrer-Policy':'no-referrer'});
      res.end(type.startsWith('application/json')?JSON.stringify(body):body);
    };
    try{
      const actualPort=server.address()?.port??port;
      const validHosts=new Set(['127.0.0.1:'+actualPort,'localhost:'+actualPort]);
      const remote=Boolean(publicHost)&&req.headers.host===publicHost;
      if(!remote&&!validHosts.has(req.headers.host))return send(403,{error:'Invalid host'});
      if(req.headers.origin && req.headers.origin!==(remote?'https://':'http://')+req.headers.host)return send(403,{error:'Invalid origin'});
      const url=new URL(req.url,'http://127.0.0.1:'+port);
      const path=url.pathname;
      if(req.method==='GET'){
        if(path==='/')return send(200,html.replace('__CSRF_TOKEN__',token),'text/html; charset=utf-8');
        if(path==='/app.js')return send(200,script,'text/javascript; charset=utf-8');
        if(path==='/style.css')return send(200,style,'text/css; charset=utf-8');
        if(path==='/api/project')return send(200,{name:project.name,base:project.base,demo:project.demo,policy:project.policy,checks:project.checks.map(c=>({id:c.id,kind:c.kind})),native:process.env.FACTORY_TRUST_NATIVE==='1'});
        if(path==='/api/runs')return send(200,store.list());
        if(path==='/api/queue'){
          const queue=await readQueue().catch(()=>null);
          return queue?send(200,queue):send(404,{error:'No coordination queue'});
        }
        const m=path.match(/^\/api\/runs\/([^/]+)\/(events|patch|graph)$/);
        if(m&&uuid.test(m[1])&&store.get(m[1])){
          if(m[2]==='events')return send(200,store.events(m[1],Math.max(0,Number(url.searchParams.get('after'))||0)));
          const artifact=m[2]==='patch'?'candidate.patch':'graph.json';
          try{return send(200,readFileSync(join(store.root,'runs',m[1],artifact),'utf8'),'text/plain; charset=utf-8');}catch{return send(404,{error:'Artifact not available'});}
        }
      }
      if(req.method==='POST'){
        if(remote&&!remoteSubmit)return send(403,{error:'Remote access is view-only'});
        if(req.headers['x-factory-token']!==token||req.headers['content-type']!=='application/json')return send(403,{error:'Missing local session token or JSON content type'});
        if(path==='/api/runs'){
          let size=0,chunks=[];
          for await(const chunk of req){size+=chunk.length;if(size>128000)return send(413,{error:'Request too large'});chunks.push(chunk);}
          const body=JSON.parse(Buffer.concat(chunks).toString());
          if(body.adapter!=='mock'&&process.env.FACTORY_TRUST_NATIVE!=='1')return send(403,{error:'Native mode is disabled'});
          const {id}=kernel.submit(body);
          return send(202,{id});
        }
        const m=path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
        if(m&&uuid.test(m[1]))return send(kernel.cancel(m[1])?200:409,{id:m[1]});
      }
      send(404,{error:'Not found'});
    }catch(e){send(400,{error:e.message});}
  });
  server.requestTimeout=15000;
  return server;
}
