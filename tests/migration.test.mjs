import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root=fileURLToPath(new URL('../',import.meta.url));
async function unusedPort(){const s=netServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p}
test('versioned expense migration preserves existing Phase 1 rows',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fairshare-migration-')),file=join(dir,'fairshare.sqlite');
  const legacy=new DatabaseSync(file);legacy.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT NOT NULL,avatar TEXT NOT NULL,recovery_hash TEXT UNIQUE,created_at TEXT NOT NULL);
    CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires_at TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE groups(id TEXT PRIMARY KEY,name TEXT NOT NULL,invite_hash TEXT UNIQUE NOT NULL,invite_code TEXT NOT NULL,invite_expires_at TEXT,created_at TEXT NOT NULL,created_by TEXT NOT NULL REFERENCES users(id));
    CREATE TABLE memberships(group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,role TEXT NOT NULL CHECK(role IN ('admin','member')),joined_at TEXT NOT NULL,PRIMARY KEY(group_id,user_id));
    CREATE TABLE activity(id TEXT PRIMARY KEY,group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,user_id TEXT REFERENCES users(id) ON DELETE SET NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE messages(id TEXT PRIMARY KEY,group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,body TEXT NOT NULL,created_at TEXT NOT NULL);
    INSERT INTO users VALUES('user-a','Legacy user','orbit',NULL,'2026-01-01T00:00:00.000Z');
    INSERT INTO groups VALUES('group-a','Legacy group','code-hash','ABC12345',NULL,'2026-01-01T00:00:00.000Z','user-a');
    INSERT INTO memberships VALUES('group-a','user-a','admin','2026-01-01T00:00:00.000Z');
    INSERT INTO activity VALUES('activity-a','group-a','user-a','created','Legacy group created','2026-01-01T00:00:00.000Z');
    INSERT INTO messages VALUES('message-a','group-a','user-a','Legacy conversation','2026-01-01T00:00:00.000Z');`);legacy.close();
  const port=await unusedPort(),child=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,env:{...process.env,PORT:String(port),FAIRSHARE_DATA_DIR:dir,NODE_ENV:'test'},stdio:'ignore'});
  t.after(async()=>{if(child.exitCode===null)await new Promise(resolve=>{child.once('exit',resolve);child.kill()});await rm(dir,{recursive:true,force:true})});
  let ready=false;for(let i=0;i<100;i++){try{if((await fetch(`http://127.0.0.1:${port}/api/me`)).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100))}assert.equal(ready,true);
  const migrated=new DatabaseSync(file,{readOnly:true});
  for(const table of ['users','groups','memberships','activity','messages'])assert.equal(migrated.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,1,`${table} row preserved`);
  assert.equal(migrated.prepare('SELECT COUNT(*) n FROM expenses').get().n,0);
  const versions=migrated.prepare('SELECT version,name FROM schema_migrations ORDER BY version').all().map(row=>({...row}));assert.deepEqual(versions,[{version:1,name:'expense-ledger'},{version:2,name:'smart-bills'},{version:3,name:'bill-ocr-jobs'},{version:4,name:'bill-claims-payments'},{version:5,name:'ocr-labels-and-admin-allocations'},{version:6,name:'bill-selection-locks-tax-rates'},{version:7,name:'bill-receipt-metadata'},{version:8,name:'group-soft-delete'},{version:9,name:'bill-ledger-link-and-safe-delete'},{version:10,name:'backfill-published-bill-expenses'}]);
  assert.equal(migrated.prepare('SELECT COUNT(*) n FROM bills').get().n,0);
  assert.equal(migrated.prepare('SELECT COUNT(*) n FROM bill_ocr_jobs').get().n,0);
  migrated.close();
});
