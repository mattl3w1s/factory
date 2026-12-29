import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mergeUsage } from './adapters.mjs';

export class Store {
  constructor(root) {
    mkdirSync(root,{recursive:true,mode:0o700}); chmodSync(root,0o700);
    this.root=root; this.db=new DatabaseSync(join(root,'factory.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, created TEXT NOT NULL, status TEXT NOT NULL, spec TEXT NOT NULL, usage TEXT NOT NULL DEFAULT '{}', result TEXT);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, ts TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_run ON events(run_id,seq);`);
  }
  create(spec) {
    const id=randomUUID();
    this.db.prepare('INSERT INTO runs(id,created,status,spec) VALUES(?,?,?,?)').run(id,new Date().toISOString(),'queued',JSON.stringify(spec));
    this.event(id,'run.queued',{});return id;
  }
  event(id,kind,payload) {
    this.db.prepare('INSERT INTO events(run_id,ts,kind,payload) VALUES(?,?,?,?)').run(id,new Date().toISOString(),kind,JSON.stringify(payload));
    if(kind==='usage') {
      const current=this.get(id).usage;
      this.db.prepare('UPDATE runs SET usage=? WHERE id=?').run(JSON.stringify(mergeUsage(current,payload)),id);
    }
  }
  setUsage(id,usage){this.db.prepare('UPDATE runs SET usage=? WHERE id=?').run(JSON.stringify(usage),id);}
  status(id,status,result=null) {
    this.db.prepare('UPDATE runs SET status=?,result=? WHERE id=?').run(status,result===null?null:JSON.stringify(result),id);
    this.event(id,'run.'+status,result??{});
  }
  decode(row){return row?{...row,spec:JSON.parse(row.spec),usage:JSON.parse(row.usage),result:row.result?JSON.parse(row.result):null}:null;}
  get(id){return this.decode(this.db.prepare('SELECT * FROM runs WHERE id=?').get(id));}
  list(){return this.db.prepare('SELECT * FROM runs ORDER BY created DESC LIMIT 200').all().map(r=>this.decode(r));}
  events(id,after=0){return this.db.prepare('SELECT seq,ts,kind,payload FROM events WHERE run_id=? AND seq>? ORDER BY seq LIMIT 500').all(id,after).map(e=>({...e,payload:JSON.parse(e.payload)}));}
  close(){this.db.close();}
}
