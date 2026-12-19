import { createServer } from 'node:http';
import 'dotenv/config';
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations } from './lib/migrations.mjs';
import {
  createExpense, updateExpense, getExpense, listGroupExpenses,
  getMemberRows, getExpenseMemberRows, getGroupLedger, getExpenseAudits,
} from './lib/expense-service.mjs';
import { randomUUID } from 'node:crypto';
import { uploadBill, billSnapshot, saveBill, publishBill, saveOcrResult } from './lib/bill-service.mjs';
import { processReceipt } from './lib/ocr.mjs';
import { initializeSelections, submitSelection, disputeSelection, selectionDashboard, provisionalBillLiabilities, setSelectionDecision, finalizeBill, reopenBill, submitPayment, decidePayment, disputePayment, billPaymentSummary, submitPaymentExplanation, respondPaymentExplanation, confirmMemberPaymentReceived, reverseMemberPaymentConfirmation } from './lib/claims.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(process.env.FAIRSHARE_DATA_DIR || resolve(ROOT, 'data'));
mkdirSync(DATA_DIR, { recursive: true });
const RECEIPT_DIR = resolve(DATA_DIR, 'receipts');
mkdirSync(RECEIPT_DIR, { recursive: true });
const db = new DatabaseSync(resolve(DATA_DIR, 'fairshare.sqlite'));
db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL, recovery_hash TEXT UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, invite_hash TEXT UNIQUE NOT NULL, invite_code TEXT NOT NULL, invite_expires_at TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id));
CREATE TABLE IF NOT EXISTS memberships (group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK(role IN ('admin','member')), joined_at TEXT NOT NULL, PRIMARY KEY(group_id,user_id));
CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, user_id TEXT REFERENCES users(id) ON DELETE SET NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS activity_group_time_idx ON activity(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_group_time_idx ON messages(group_id, created_at DESC);`);
applyMigrations(db);

const SESSION_DAYS = 30;
const COOKIE = 'fairshare_session';
const json = (res, status, value, extra = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(value));
};
const now = () => new Date().toISOString();
const hash = (value) => createHash('sha256').update(value).digest('hex');
const id = () => randomBytes(16).toString('hex');
const token = (n = 32) => randomBytes(n).toString('base64url');
function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;
}
function readCookie(req, name) {
  const pair = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`));
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null;
}
function requestUser(req) {
  const raw = readCookie(req, COOKIE);
  if (!raw) return null;
  return db.prepare('SELECT users.id, users.name, users.avatar FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token_hash=? AND sessions.expires_at>?').get(hash(raw), now()) || null;
}
function requireUser(req, res) {
  const user = requestUser(req);
  if (!user) json(res, 401, { error: 'Your session has expired. Please restore your guest identity or create one.' });
  return user;
}
function body(req, limit = 1500000) {
  return new Promise((resolveBody, reject) => {
    let data = ''; req.on('data', chunk => { data += chunk; if (data.length > limit) { reject(Object.assign(new Error('Request is too large.'), { status: 413 })); req.destroy(); } });
    req.on('end', () => { try { resolveBody(JSON.parse(data || '{}')); } catch { reject(Object.assign(new Error('Send valid JSON.'), { status: 400 })); } });
    req.on('error', reject);
  });
}
function rawBody(req,limit=10*1024*1024){return new Promise((resolveBody,reject)=>{const chunks=[];let size=0;req.on('data',chunk=>{size+=chunk.length;if(size>limit){reject(Object.assign(new Error('Receipt files must be 10 MB or smaller.'),{status:413}));req.resume();return}chunks.push(chunk)});req.on('end',()=>resolveBody(Buffer.concat(chunks)));req.on('error',reject)})}
function safeName(value, max = 48) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().replace(/\s+/g, ' ').slice(0, max);
}
function validAvatar(value) {
  const avatars = ['orbit','moss','comet','peach','wave','luna','sprout','ember','cloud','berry','pixel','sol'];
  if (typeof value === 'string' && avatars.includes(value)) return value;
  if (typeof value !== 'string') return null;
  const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match || value.length > 1400000) return null;
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 1024 * 1024) return null;
  const sig = bytes.subarray(0, 12);
  let width=0,height=0,good=false;
  if(match[1]==='png' && bytes.length>=24 && sig.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))){good=true;width=bytes.readUInt32BE(16);height=bytes.readUInt32BE(20)}
  if(match[1]==='jpeg' && sig[0]===255 && sig[1]===216 && sig[2]===255){
    good=true;let offset=2;
    while(offset+4<bytes.length){if(bytes[offset]!==255){offset++;continue}const marker=bytes[offset+1];offset+=2;if(marker===0xd8||marker===0xd9||marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;if(offset+2>bytes.length)break;const length=bytes.readUInt16BE(offset);if(length<2||offset+length>bytes.length)break;if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){height=bytes.readUInt16BE(offset+3);width=bytes.readUInt16BE(offset+5);break}offset+=length;}
  }
  if(match[1]==='webp' && sig.toString('ascii',0,4)==='RIFF' && sig.toString('ascii',8,12)==='WEBP'){
    const kind=bytes.toString('ascii',12,16);good=true;
    if(kind==='VP8X'&&bytes.length>=30){width=1+bytes[24]+(bytes[25]<<8)+(bytes[26]<<16);height=1+bytes[27]+(bytes[28]<<8)+(bytes[29]<<16)}
    else if(kind==='VP8 '&&bytes.length>=30){width=bytes.readUInt16LE(26)&0x3fff;height=bytes.readUInt16LE(28)&0x3fff}
    else if(kind==='VP8L'&&bytes.length>=25){const bits=bytes.readUInt32LE(21);width=(bits&0x3fff)+1;height=((bits>>>14)&0x3fff)+1}
  }
  return good && width>0 && height>0 && width<=4096 && height<=4096 && width*height<=10000000 ? value : null;
}
function createSession(res, userId) {
  const raw = token(); const created = now(); const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').run(hash(raw), userId, expires, created);
  res.setHeader('Set-Cookie', cookie(COOKIE, raw, SESSION_DAYS * 86400));
}
function activity(groupId, userId, kind, detail) {
  db.prepare('INSERT INTO activity(id,group_id,user_id,kind,detail,created_at) VALUES(?,?,?,?,?,?)').run(id(), groupId, userId, kind, detail, now());
}
function ensureBillExpense(groupId,bill,userId,timestamp){
  const existing=db.prepare('SELECT id FROM expenses WHERE source_bill_id=?').get(bill.id);if(existing)return existing.id;
  const expenseId=randomUUID(),lineId=randomUUID(),key=`bill-${bill.id}`,requestHash=createHash('sha256').update(`${groupId}:${bill.id}:${bill.stated_total_paise}`).digest('hex');
  db.prepare(`INSERT INTO expenses(id,group_id,created_by,title,description,note,expense_date,category,total_paise,allocation_method,status,version,idempotency_key,request_hash,created_at,updated_at,source_bill_id) VALUES(?,?,?,?,?,?,?,?,?,'individual','incomplete',1,?,?,?,?,?)`).run(expenseId,groupId,userId,bill.restaurant_name||'Restaurant bill',`Smart bill ${bill.id}`,'',bill.bill_date||timestamp.slice(0,10),'food',bill.stated_total_paise,key,requestHash,timestamp,timestamp,bill.id);
  db.prepare('INSERT INTO expense_payers(expense_id,user_id,amount_paise) VALUES(?,?,?)').run(expenseId,userId,bill.stated_total_paise);
  db.prepare(`INSERT INTO expense_lines(id,expense_id,label,line_type,quantity_milli,unit_amount_paise,amount_paise,position,metadata_json,created_at) VALUES(?,?,?,'bill_item',NULL,NULL,?,0,?,?)`).run(lineId,expenseId,bill.restaurant_name||'Restaurant bill',bill.stated_total_paise,JSON.stringify({bill_id:bill.id}),timestamp);
  db.prepare(`INSERT INTO expense_audit(id,expense_id,actor_id,action,from_version,to_version,before_json,after_json,created_at) VALUES(?,?,?,'created',NULL,1,NULL,?,?)`).run(randomUUID(),expenseId,userId,JSON.stringify({title:bill.restaurant_name||'Restaurant bill',total_paise:bill.stated_total_paise,source_bill_id:bill.id}),timestamp);
  return expenseId;
}
function transaction(work) {
  db.exec('BEGIN IMMEDIATE');
  try { const value=work(); db.exec('COMMIT'); return value; }
  catch(error) { db.exec('ROLLBACK'); throw error; }
}
function groupSummary(groupId, userId) {
  const g = db.prepare(`SELECT g.id,g.name,g.created_at,g.invite_code,g.invite_expires_at,g.deleted_at,m.role FROM groups g JOIN memberships m ON m.group_id=g.id WHERE g.id=? AND m.user_id=? AND g.deleted_at IS NULL`).get(groupId,userId);
  if (!g) return null;
  const members = db.prepare(`SELECT u.id,u.name,u.avatar,m.role,m.joined_at FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY CASE m.role WHEN 'admin' THEN 0 ELSE 1 END,m.joined_at`).all(groupId);
  const recent = db.prepare(`SELECT a.id,a.kind,a.detail,a.created_at,u.name,u.avatar FROM activity a LEFT JOIN users u ON u.id=a.user_id WHERE a.group_id=? ORDER BY a.created_at DESC LIMIT 12`).all(groupId);
  if(g.role!=='admin'){g.invite_code=undefined;g.invite_expires_at=undefined}
  const ledger=getGroupLedger(db,groupId);
  const netByUser=new Map(ledger.balances.map(row=>[row.id,row.netPaise]));
  const confirmedBillTransfers=db.prepare(`SELECT p.confirmed_by AS receiver_id,p.user_id AS sender_id,SUM(p.amount_paise) AS amount_paise FROM bill_payments p JOIN bills b ON b.id=p.bill_id AND b.version=p.bill_version WHERE b.group_id=? AND b.deleted_at IS NULL AND p.status='confirmed' AND p.confirmed_by IS NOT NULL AND p.user_id<>b.uploaded_by GROUP BY p.confirmed_by,p.user_id`).all(groupId);
  for(const transfer of confirmedBillTransfers){netByUser.set(transfer.receiver_id,(netByUser.get(transfer.receiver_id)||0)-transfer.amount_paise);netByUser.set(transfer.sender_id,(netByUser.get(transfer.sender_id)||0)+transfer.amount_paise)}
  const balances=ledger.balances.map(row=>({...row,netPaise:netByUser.get(row.id)||0}));
  const own=balances.find(row=>row.id===userId);
  const balanceRows=g.role==='admin'?balances:balances.filter(row=>row.id===userId);
  const recentExpenses=listGroupExpenses(db,groupId,8);
  const bills=db.prepare(`SELECT b.id,b.uploaded_by AS payer_id,b.status,b.restaurant_name,b.original_name,b.bill_date,b.payment_method,b.stated_total_paise,b.version,b.ocr_status,b.ocr_error,b.updated_at,(SELECT created_at FROM bill_audit a WHERE a.bill_id=b.id AND a.action='published' ORDER BY a.created_at DESC LIMIT 1) AS published_at FROM bills b WHERE b.group_id=? AND b.deleted_at IS NULL ${g.role==='admin'?'':'AND b.status IN (\'published\',\'finalized\')'} ORDER BY b.updated_at DESC LIMIT 20`).all(groupId);
  const billCollections=g.role==='admin'?bills.filter(b=>['published','finalized'].includes(b.status)).map(b=>{
    const dashboard=selectionDashboard(db,b.id,b.version,members),finalized=b.status==='finalized',confirmed=dashboard.selections.filter(s=>s.user_id!==b.payer_id).reduce((sum,s)=>sum+(s.payment_status?.confirmed_paise||0),0),owed=dashboard.selections.filter(s=>s.user_id!==b.payer_id).reduce((sum,s)=>sum+(s.liability?.total_paise||0),0),billItems=finalized?[]:db.prepare('SELECT item_type,amount_paise,tax_included FROM bill_items WHERE bill_id=? AND version=?').all(b.id,b.version),estimates=finalized?new Map():provisionalBillLiabilities(billItems,dashboard.selections);
    return {...b,finalized,collected_paise:confirmed,outstanding_paise:finalized?Math.max(0,owed-confirmed):null,provisional_unclaimed_paise:dashboard.unclaimed.reduce((sum,i)=>sum+i.unclaimed_paise,0),awaiting_selections:dashboard.selections.filter(s=>s.status==='awaiting').length,selections:dashboard.selections.map(s=>({...s,item_subtotal_paise:s.liability?.food_paise??s.claims.reduce((sum,c)=>sum+c.amount_paise,0),provisional_liability:finalized?null:estimates.get(s.user_id)??null,payment_status:finalized&&s.user_id===b.payer_id?'self_paid':s.payment_status?.status||'not_paid'}))};
  }):undefined;
  const collection= g.role==='admin'?db.prepare(`SELECT COALESCE((SELECT SUM(p.amount_paise) FROM bill_payments p JOIN bills b ON b.id=p.bill_id AND b.version=p.bill_version WHERE b.group_id=? AND b.deleted_at IS NULL AND p.status='confirmed' AND p.user_id<>b.uploaded_by),0) collected,COALESCE((SELECT SUM(l.total_paise) FROM bill_liabilities l JOIN bills b ON b.id=l.bill_id AND b.version=l.bill_version WHERE b.group_id=? AND b.deleted_at IS NULL AND l.user_id<>b.uploaded_by),0) owed`).get(groupId,groupId):null;
  return { ...g, member_count: members.length, members, recent,
    totals:{spending:ledger.totalPaise,expenses:ledger.expenseCount,allocated:ledger.totalAllocatedPaise,pending:ledger.pendingAllocationPaise,incomplete:ledger.incompleteCount},
    balance:own?.netPaise||0,owes_paise:Math.max(0,-(own?.netPaise||0)),receives_paise:Math.max(0,own?.netPaise||0),
    balances:balanceRows,recent_expenses:recentExpenses,bills,bill_collections:billCollections,admin_financials:g.role==='admin'?{paid_by_admin:own?.paidPaise||0,collected:collection.collected,outstanding:Math.max(0,collection.owed-collection.collected)}:undefined };
}
function recoveryCode() { return token(18).replace(/-/g,'A').replace(/_/g,'B').toUpperCase().match(/.{1,4}/g).join('-'); }
function recordRecovery(userId, code) { db.prepare('UPDATE users SET recovery_hash=? WHERE id=?').run(hash(code.replaceAll('-','').toUpperCase()),userId); }
const rate = new Map();
function limited(req, key, max = 20) {
  const ip = req.socket.remoteAddress || 'unknown', k = `${key}:${ip}`, t = Date.now();
  const entry = rate.get(k) || { count: 0, start: t };
  if (t - entry.start > 60000) { entry.count = 0; entry.start = t; }
  entry.count++; rate.set(k, entry); return entry.count > max;
}

async function handler(req, res) {
  res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('X-Frame-Options','DENY'); res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  const url = new URL(req.url, 'http://localhost'); const path = url.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, { Allow:'GET, POST, PATCH, DELETE, OPTIONS' }); return res.end(); }
  if (req.method !== 'GET' && path.startsWith('/api/') && req.headers.origin) {
    const origin = new URL(req.headers.origin).host;
    if (origin !== req.headers.host) return json(res,403,{error:'Cross-site requests are not allowed.'});
  }
  try {
    if (path.startsWith('/api/')) {
      if (req.method === 'GET' && path === '/api/me') {
        const user = requestUser(req); if (!user) return json(res,200,{user:null,groups:[],deleted_groups:[]});
        const groups = db.prepare('SELECT g.id,g.name,g.created_at,m.role,(SELECT COUNT(*) FROM memberships x WHERE x.group_id=g.id) member_count FROM groups g JOIN memberships m ON m.group_id=g.id WHERE m.user_id=? AND g.deleted_at IS NULL ORDER BY g.created_at DESC').all(user.id);
        const deleted_groups=db.prepare("SELECT g.id,g.name,g.deleted_at,g.deletion_reason,m.role FROM groups g JOIN memberships m ON m.group_id=g.id WHERE m.user_id=? AND m.role='admin' AND g.deleted_at IS NOT NULL ORDER BY g.deleted_at DESC").all(user.id);
        return json(res,200,{ user, groups, deleted_groups });
      }
      if (req.method === 'POST' && path === '/api/identity') {
        if (limited(req,'identity',10)) return json(res,429,{error:'Please wait a moment before trying again.'});
        const b = await body(req); const name = safeName(b.name); const avatar = validAvatar(b.avatar);
        if (name.length < 2) return json(res,400,{error:'Enter a name with at least two characters.'});
        if (!avatar) return json(res,400,{error:'Choose one of the illustrated avatars or upload a PNG, JPG, or WebP image under 1 MB.'});
        const userId = id(), recovery = recoveryCode(), created = now();
        db.prepare('INSERT INTO users(id,name,avatar,recovery_hash,created_at) VALUES(?,?,?,?,?)').run(userId,name,avatar,hash(recovery.replaceAll('-','')),created);
        createSession(res,userId); return json(res,201,{user:{id:userId,name,avatar},recovery_code:recovery});
      }
      if (req.method === 'POST' && path === '/api/recover') {
        if (limited(req,'recover',8)) return json(res,429,{error:'Too many recovery attempts. Please try again shortly.'});
        const b = await body(req); const code = typeof b.code==='string' ? b.code.replace(/[^A-Za-z0-9]/g,'').toUpperCase() : '';
        if (code.length !== 24) return json(res,400,{error:'Enter the 24-character recovery key.'});
        const user = db.prepare('SELECT id,name,avatar FROM users WHERE recovery_hash=?').get(hash(code));
        if (!user) return json(res,401,{error:'That recovery key was not recognized.'});
        createSession(res,user.id); return json(res,200,{user});
      }
      if (req.method === 'POST' && path === '/api/logout') {
        const raw = readCookie(req,COOKIE); if (raw) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(raw));
        res.setHeader('Set-Cookie',cookie(COOKIE,'',0)); return json(res,200,{ok:true});
      }
      const user = requireUser(req,res); if (!user) return;
      if (req.method === 'PATCH' && path === '/api/me') {
        const b = await body(req); const name = safeName(b.name); const avatar = validAvatar(b.avatar);
        if (name.length < 2 || !avatar) return json(res,400,{error:'Check the name and avatar, then try again.'});
        db.prepare('UPDATE users SET name=?,avatar=? WHERE id=?').run(name,avatar,user.id); return json(res,200,{user:{...user,name,avatar}});
      }
      if (req.method === 'POST' && path === '/api/me/recovery') {
        const code = recoveryCode(); recordRecovery(user.id,code); return json(res,200,{recovery_code:code});
      }
      if (req.method === 'POST' && path === '/api/groups') {
        const b = await body(req); const name = safeName(b.name,60);
        if (name.length < 2) return json(res,400,{error:'Group names need at least two characters.'});
        let groupId, code; db.exec('BEGIN IMMEDIATE');
        try {
          groupId=id(); code=token(7).replace(/[-_]/g,'').slice(0,8).toUpperCase();
          db.prepare('INSERT INTO groups(id,name,invite_hash,invite_code,created_at,created_by) VALUES(?,?,?,?,?,?)').run(groupId,name,hash(code),code,now(),user.id);
          db.prepare('INSERT INTO memberships(group_id,user_id,role,joined_at) VALUES(?,?,?,?)').run(groupId,user.id,'admin',now());
          activity(groupId,user.id,'created',`${user.name} created ${name}`); db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        return json(res,201,{group:groupSummary(groupId,user.id)});
      }
      if (req.method === 'POST' && path === '/api/groups/preview') {
        const b = await body(req); const code = typeof b.code==='string' ? b.code.trim().toUpperCase() : '';
        const g = db.prepare('SELECT id,name,invite_expires_at,created_at FROM groups WHERE invite_hash=? AND invite_code=? AND deleted_at IS NULL').get(hash(code),code);
        if (!g || (g.invite_expires_at && g.invite_expires_at < now())) return json(res,404,{error:'This invitation is invalid or has expired.'});
        const count = db.prepare('SELECT COUNT(*) n FROM memberships WHERE group_id=?').get(g.id).n;
        return json(res,200,{group:{name:g.name,member_count:count,expires_at:g.invite_expires_at}});
      }
      if (req.method === 'POST' && path === '/api/groups/join') {
        const b=await body(req); const code=typeof b.code==='string'?b.code.trim().toUpperCase():'';
        const g=db.prepare('SELECT id,name,invite_expires_at FROM groups WHERE invite_hash=? AND invite_code=? AND deleted_at IS NULL').get(hash(code),code);
        if (!g || (g.invite_expires_at && g.invite_expires_at < now())) return json(res,404,{error:'This invitation is invalid or has expired.'});
        const exists=db.prepare('SELECT 1 FROM memberships WHERE group_id=? AND user_id=?').get(g.id,user.id);
        if (!exists) {
          const joinedAt=now();
          transaction(()=>{
            db.prepare('INSERT INTO memberships(group_id,user_id,role,joined_at) VALUES(?,?,?,?)').run(g.id,user.id,'member',joinedAt);
            for(const bill of db.prepare("SELECT id,version FROM bills WHERE group_id=? AND status='published' AND deleted_at IS NULL").all(g.id))initializeSelections(db,bill.id,bill.version,[user.id],joinedAt);
            activity(g.id,user.id,'joined',`${user.name} joined the group`);
          });
        }
        return json(res,200,{group:groupSummary(g.id,user.id)});
      }
      const directGroupMatch=path.match(/^\/api\/groups\/([a-f0-9]+)(?:\/(leave|leave-preview|restore))?$/);
      if(directGroupMatch){
        const [,groupId,action]=directGroupMatch;
        const group=db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
        if(!group)return json(res,404,{error:'Group not found.'});
        const membership=db.prepare('SELECT role FROM memberships WHERE group_id=? AND user_id=?').get(groupId,user.id);
        if(!membership && !action)return json(res,404,{error:'Group not found.'});
        if(req.method==='DELETE'&&!action){
          if(!membership)return json(res,404,{error:'Group not found.'});
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can delete this group.'});
          if(group.deleted_at)return json(res,409,{error:'This group is already deleted.'});
          const b=await body(req).catch(()=>({}));
          transaction(()=>{db.prepare("UPDATE groups SET deleted_at=?,deleted_by=?,deletion_reason=? WHERE id=?").run(now(),user.id,String(b.reason||'').slice(0,500),groupId);activity(groupId,user.id,'deleted',`${user.name} deleted ${group.name}; financial history is preserved`)});
          return json(res,200,{deleted:true,financial_history_preserved:true,restorable:true});
        }
        if(action==='restore'&&req.method==='POST'){
          if(!membership||membership.role!=='admin')return json(res,403,{error:'Only a group admin can restore this group.'});
          if(!group.deleted_at)return json(res,409,{error:'This group is not deleted.'});
          db.prepare('UPDATE groups SET deleted_at=NULL,deleted_by=NULL,deletion_reason=?,restored_at=? WHERE id=?').run('',now(),groupId);
          activity(groupId,user.id,'restored',`${user.name} restored ${group.name}`);
          return json(res,200,{restored:true,group:groupSummary(groupId,user.id)});
        }
        if(action==='leave-preview'&&req.method==='GET'){
          if(!membership)return json(res,404,{error:'Group not found.'});
          const ledger=getGroupLedger(db,groupId);
          const balance=ledger.balances.find(row=>row.id===user.id);
          return json(res,200,{member_role:membership.role,owes_paise:Math.max(0,-(balance?.netPaise||0)),receives_paise:Math.max(0,balance?.netPaise||0),transfer_required:membership.role==='admin',active_members:getMemberRows(db,groupId).filter(row=>row.id!==user.id).map(row=>({id:row.id,name:row.name,role:row.role}))});
        }
        if(action==='leave'&&(req.method==='POST'||req.method==='DELETE')){
          if(!membership)return json(res,404,{error:'Group not found.'});
          if(group.deleted_at)return json(res,409,{error:'Deleted groups cannot be used.'});
          const b=await body(req).catch(()=>({}));
          if(membership.role==='admin'){
            if(!b.transfer_to)return json(res,409,{error:'Transfer ownership to another active member before leaving.'});
            const target=db.prepare('SELECT role FROM memberships WHERE group_id=? AND user_id=?').get(groupId,b.transfer_to);
            if(!target||b.transfer_to===user.id)return json(res,400,{error:'Choose another active member to receive ownership.'});
          }
          transaction(()=>{
            if(membership.role==='admin')db.prepare("UPDATE memberships SET role='admin' WHERE group_id=? AND user_id=?").run(groupId,b.transfer_to);
            db.prepare('DELETE FROM memberships WHERE group_id=? AND user_id=?').run(groupId,user.id);
            activity(groupId,user.id,'left',`${user.name} left ${group.name}`);
          });
          return json(res,200,{left:true,financial_history_preserved:true});
        }
      }
      const groupMatch = path.match(/^\/api\/groups\/([a-f0-9]+)(?:\/(settings|invite|members|messages|balances|expenses|bills)(?:\/([a-f0-9]+)(?:\/(audit|file|history|process|publish|selection|settlement|deadline|reminders|finalize|selection-review|payments|payment-review|payment-explanation|payment-explanation-review|reopen))?)?)?$/);
      if (groupMatch) {
        const [,groupId,action,expenseId,subAction] = groupMatch; const membership=db.prepare('SELECT role FROM memberships WHERE group_id=? AND user_id=?').get(groupId,user.id);
        if (!membership) return json(res,404,{error:'Group not found.'});
        const activeGroup=db.prepare('SELECT deleted_at FROM groups WHERE id=?').get(groupId);
        if(!activeGroup)return json(res,404,{error:'Group not found.'});
        if(activeGroup.deleted_at)return json(res,410,{error:'This group was deleted. Financial history is preserved, but no new or existing member actions are available.'});
        if(action==='bills'&&expenseId&&db.prepare('SELECT 1 FROM bills WHERE id=? AND group_id=? AND deleted_at IS NOT NULL').get(expenseId,groupId))return json(res,404,{error:'Bill not found.'});
        if (req.method==='GET' && !action) return json(res,200,{group:groupSummary(groupId,user.id)});
        if(action==='bills'&&!expenseId&&req.method==='GET'){
          const statusFilter=url.searchParams.get('status');
          const bills=db.prepare(`SELECT b.id,b.group_id,b.uploaded_by,b.original_name,b.mime_type,b.file_size,b.status,b.restaurant_name,b.payment_method,b.receipt_number,b.bill_date,b.subtotal_paise,b.stated_total_paise,b.reason,b.version,b.ocr_status,b.ocr_engine,b.ocr_error,b.created_at,b.updated_at,(SELECT created_at FROM bill_audit a WHERE a.bill_id=b.id AND a.action='published' ORDER BY a.created_at DESC LIMIT 1) AS published_at FROM bills b WHERE b.group_id=? AND b.deleted_at IS NULL ORDER BY b.updated_at DESC LIMIT 100`).all(groupId).filter(b=>membership.role==='admin'||b.status==='published'||b.status==='finalized').filter(b=>!statusFilter||b.status===statusFilter);
          return json(res,200,{bills});
        }
        if(action==='bills'&&!expenseId&&req.method==='POST'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can upload receipts.'});
          if(limited(req,'bill-upload',10))return json(res,429,{error:'Too many uploads. Please wait a minute.'});
          const mime=req.headers['content-type'];if(!['image/jpeg','image/png','application/pdf'].includes(mime))return json(res,400,{error:'Use the JPG, PNG, or PDF receipt upload format.'});
          const buffer=await rawBody(req),storageExt=mime==='image/jpeg'?'jpg':mime==='image/png'?'png':'pdf',billId=id(),storageFile=resolve(RECEIPT_DIR,`${billId}.${storageExt}`);
          const uploaded=transaction(()=>uploadBill(db,{id:()=>billId,groupId,userId:user.id,name:decodeURIComponent(req.headers['x-file-name']||'receipt').slice(0,200),mime,buffer,now:now()}));
          try{writeFileSync(storageFile,buffer,{flag:'wx',mode:0o600});transaction(()=>db.prepare("INSERT INTO bill_audit(id,bill_id,actor_id,action,to_version,snapshot_json,created_at) VALUES(?,?,?,'uploaded',1,?,?)").run(randomUUID(),uploaded.id,user.id,JSON.stringify(uploaded),now()))}catch(error){try{unlinkSync(storageFile)}catch{}transaction(()=>db.prepare('DELETE FROM bills WHERE id=?').run(uploaded.id));throw error}
          return json(res,201,{bill:uploaded});
        }
        if(action==='bills'&&expenseId&&req.method==='GET'&&subAction==='selection'){
          const bill=db.prepare('SELECT id,status,version,restaurant_name,payment_method,selection_deadline,selection_locked,stated_total_paise,finalized_at FROM bills WHERE id=? AND group_id=? AND deleted_at IS NULL').get(expenseId,groupId);if(!bill||!['published','finalized'].includes(bill.status))return json(res,404,{error:'Published bill not found.'});const selection=db.prepare('SELECT * FROM bill_selections WHERE bill_id=? AND bill_version=? AND user_id=?').get(expenseId,bill.version,user.id);if(!selection)return json(res,404,{error:'Your selection record was not found.'});const claims=db.prepare('SELECT c.*,i.label,i.quantity_milli AS receipt_quantity,i.amount_paise AS item_total_paise,i.unit_price_paise,i.divisible FROM bill_item_claims c JOIN bill_items i ON i.id=c.bill_item_id WHERE c.selection_id=?').all(selection.id);const liability=db.prepare('SELECT * FROM bill_liabilities WHERE bill_id=? AND bill_version=? AND user_id=?').get(expenseId,bill.version,user.id)||null;const payment=billPaymentSummary(db,expenseId,bill.version,user.id,liability);const paymentExplanation=db.prepare('SELECT * FROM bill_payment_explanations WHERE bill_id=? AND bill_version=? AND user_id=?').get(expenseId,bill.version,user.id)||null;const reminder=db.prepare('SELECT kind,created_at FROM bill_reminders WHERE bill_id=? AND user_id=? ORDER BY created_at DESC LIMIT 1').get(expenseId,user.id)||null;return json(res,200,{bill,selection,claims,liability,payment,payment_explanation:paymentExplanation,reminder,items:billSnapshot(db,expenseId).items});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='selection'){
          const b=await body(req,150000);if(b.dispute){const result=transaction(()=>disputeSelection(db,{billId:expenseId,version:b.version,userId:user.id,reason:b.reason,now:now()}));return json(res,200,{selection:result})}const result=transaction(()=>submitSelection(db,{billId:expenseId,version:b.version,userId:user.id,noneConsumed:b.none_consumed===true,noneReason:b.none_reason,explanation:b.explanation,claims:b.claims,idempotencyKey:b.idempotency_key,now:now()}));return json(res,result.duplicate?200:201,result);
        }
        if(action==='bills'&&expenseId&&req.method==='GET'&&subAction==='settlement'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can view the settlement dashboard.'});
          const bill=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Bill not found.'});
          const members=getMemberRows(db,groupId),dashboard=selectionDashboard(db,expenseId,bill.version,members),confirmed=db.prepare("SELECT COALESCE(SUM(amount_paise),0) n FROM bill_payments WHERE bill_id=? AND bill_version=? AND status='confirmed' AND user_id<>?").get(expenseId,bill.version,bill.uploaded_by).n,payerLiability=db.prepare('SELECT COALESCE(SUM(total_paise),0) n FROM bill_liabilities WHERE bill_id=? AND bill_version=? AND user_id=?').get(expenseId,bill.version,bill.uploaded_by).n;
          const totals={bill_paise:bill.stated_total_paise,food_paise:dashboard.items.reduce((n,i)=>n+i.amount_paise,0),tax_paise:dashboard.items.filter(i=>i.item_type==='tax'&&!i.tax_included).reduce((n,i)=>n+i.amount_paise,0),charges_paise:dashboard.items.filter(i=>i.item_type==='charge').reduce((n,i)=>n+i.amount_paise,0),discount_paise:Math.abs(dashboard.items.filter(i=>i.item_type==='discount').reduce((n,i)=>n+i.amount_paise,0)),collected_paise:confirmed,outstanding_paise:Math.max(0,(db.prepare('SELECT COALESCE(SUM(total_paise),0) n FROM bill_liabilities WHERE bill_id=? AND bill_version=?').get(expenseId,bill.version).n)-payerLiability-confirmed)};
          const counts={submitted:dashboard.selections.filter(s=>s.status==='submitted').length,awaiting:dashboard.selections.filter(s=>s.status==='awaiting').length,none:dashboard.selections.filter(s=>s.status==='none_consumed').length,paid:dashboard.selections.filter(s=>s.user_id===bill.uploaded_by&&bill.status==='finalized'||s.payment_status.status==='fully_paid').length,pending:dashboard.selections.filter(s=>!(s.user_id===bill.uploaded_by&&bill.status==='finalized')&&s.payment_status.status!=='fully_paid').length,disputed:dashboard.selections.filter(s=>['disputed','admin_review_required'].includes(s.status)||s.payment_status.status==='disputed').length};
          return json(res,200,{bill:billSnapshot(db,expenseId),...dashboard,totals,counts});
        }
        if(action==='bills'&&expenseId&&req.method==='PATCH'&&subAction==='deadline'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can set selection deadlines.'});const b=await body(req);const bill=db.prepare('SELECT status,version FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill||bill.status!=='published')return json(res,409,{error:'Only a published bill can have an open selection deadline.'});if(b.version!==bill.version)return json(res,409,{error:'This bill changed. Refresh before setting the deadline.'});const deadline=b.deadline===null?null:typeof b.deadline==='string'&&Number.isFinite(Date.parse(b.deadline))?new Date(b.deadline).toISOString():null;if(b.deadline!==null&&!deadline)return json(res,400,{error:'Enter a valid deadline date and time.'});if(b.locked!==undefined&&typeof b.locked!=='boolean')return json(res,400,{error:'Selection lock must be true or false.'});db.prepare('UPDATE bills SET selection_deadline=?,selection_locked=COALESCE(?,selection_locked),updated_at=? WHERE id=?').run(deadline,b.locked===undefined?null:b.locked?1:0,now(),expenseId);return json(res,200,{selection_deadline:deadline,selection_locked:b.locked===undefined?undefined:b.locked});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='reminders'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can send reminders.'});const b=await body(req);if(!['selection','payment'].includes(b.kind)||!getMemberRows(db,groupId).some(m=>m.id===b.user_id))return json(res,400,{error:'Choose a current member and reminder type.'});const bill=db.prepare('SELECT status FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Bill not found.'});const ts=now();db.prepare('INSERT INTO bill_reminders(id,bill_id,actor_id,user_id,kind,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(),expenseId,user.id,b.user_id,b.kind,ts);activity(groupId,user.id,'bill_reminder',`${user.name} sent a ${b.kind} reminder for a group bill`);return json(res,201,{sent:true,delivery:'in_app',created_at:ts});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='selection-review'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can review member selections.'});const b=await body(req);const belongs=db.prepare('SELECT 1 FROM bill_selections s JOIN bills bill ON bill.id=s.bill_id WHERE s.id=? AND bill.id=? AND bill.group_id=?').get(b.selection_id,expenseId,groupId);if(!belongs)return json(res,404,{error:'Selection not found.'});return json(res,200,{selection:transaction(()=>setSelectionDecision(db,{selectionId:b.selection_id,actorId:user.id,status:b.status,response:b.response,now:now()}))});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='finalize'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can finalize the bill.'});const b=await body(req,500000),current=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!current)return json(res,404,{error:'Bill not found.'});if(b.version!==current.version)return json(res,409,{error:'This bill changed. Refresh before finalizing.'});const result=transaction(()=>{const timestamp=now(),value=finalizeBill(db,{billId:expenseId,version:b.version,actorId:user.id,memberRows:getMemberRows(db,groupId),policies:b.policies,unclaimedAllocations:b.unclaimed_allocations,reason:b.reason,now:timestamp}),expense=db.prepare('SELECT id FROM expenses WHERE source_bill_id=? AND voided_at IS NULL').get(expenseId);if(expense){const line=db.prepare('SELECT id FROM expense_lines WHERE expense_id=? LIMIT 1').get(expense.id);db.prepare('DELETE FROM expense_allocations WHERE expense_line_id=?').run(line.id);const insert=db.prepare(`INSERT INTO expense_allocations(id,expense_line_id,user_id,amount_paise,quantity_milli,share_basis_points,allocation_method,created_at) VALUES(?,?,?, ?,NULL,NULL,'individual',?)`);for(const liability of value.liabilities)if(liability.total_paise>0)insert.run(randomUUID(),line.id,liability.user_id,liability.total_paise,timestamp);db.prepare("UPDATE expenses SET status='complete',updated_at=? WHERE id=?").run(timestamp,expense.id);db.prepare("INSERT INTO expense_audit(id,expense_id,actor_id,action,from_version,to_version,before_json,after_json,created_at) VALUES(?,?,?,'updated',1,2,?,?,?)").run(randomUUID(),expense.id,user.id,JSON.stringify({status:'incomplete'}),JSON.stringify({status:'complete',bill_id:expenseId,liabilities:value.liabilities}),timestamp)}return value});activity(groupId,user.id,'bill_finalized',`${user.name} finalized a group bill`);return json(res,200,result);
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='reopen'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can reopen a finalized bill.'});const b=await body(req);const current=db.prepare('SELECT version,status FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!current||current.status!=='finalized')return json(res,409,{error:'Only a finalized bill can be reopened.'});if(b.version!==current.version)return json(res,409,{error:'This bill changed. Refresh before reopening.'});const result=transaction(()=>reopenBill(db,{billId:expenseId,actorId:user.id,memberIds:getMemberRows(db,groupId).map(m=>m.id),reason:b.reason,now:now()}));activity(groupId,user.id,'bill_reopened',`${user.name} reopened a bill; members need to confirm their selections again`);return json(res,200,{bill:billSnapshot(db,expenseId),reconfirm_required:result.reconfirm_required});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='payments'){
          const b=await body(req,100000);if(b.admin_action){if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can confirm or reverse a member payment.'});if(b.admin_action==='confirm_received')return json(res,201,{payment:transaction(()=>confirmMemberPaymentReceived(db,{billId:expenseId,version:b.version,userId:b.user_id,actorId:user.id,now:now()}))});if(b.admin_action==='reverse_confirmation'){const belongs=db.prepare('SELECT 1 FROM bill_payments p JOIN bills bill ON bill.id=p.bill_id WHERE p.id=? AND p.bill_id=? AND bill.group_id=?').get(b.payment_id,expenseId,groupId);if(!belongs)return json(res,404,{error:'Confirmed payment not found.'});return json(res,200,{payment:transaction(()=>reverseMemberPaymentConfirmation(db,{paymentId:b.payment_id,actorId:user.id,reason:b.reason,now:now()}))})}return json(res,400,{error:'Unknown admin payment action.'})}if(b.dispute){const payment=db.prepare('SELECT id FROM bill_payments WHERE id=? AND bill_id=? AND user_id=?').get(b.payment_id,expenseId,user.id);if(!payment)return json(res,404,{error:'Payment submission not found.'});return json(res,200,{payment:transaction(()=>disputePayment(db,{paymentId:b.payment_id,userId:user.id,reason:b.reason,now:now()}))})}return json(res,201,{payment:transaction(()=>submitPayment(db,{billId:expenseId,version:b.version,userId:user.id,amount:b.amount_paise,reasonCode:b.reason_code,explanation:b.explanation,idempotencyKey:b.idempotency_key,now:now()}))});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='payment-explanation'){
          const b=await body(req,100000);return json(res,201,{explanation:transaction(()=>submitPaymentExplanation(db,{billId:expenseId,version:b.version,userId:user.id,reasonCode:b.reason_code,explanation:b.explanation,idempotencyKey:b.idempotency_key,now:now()}))});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='payment-review'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can confirm or reject payment submissions.'});const b=await body(req),belongs=db.prepare('SELECT 1 FROM bill_payments p JOIN bills bill ON bill.id=p.bill_id WHERE p.id=? AND p.bill_id=? AND bill.group_id=?').get(b.payment_id,expenseId,groupId);if(!belongs)return json(res,404,{error:'Payment submission not found.'});return json(res,200,{payment:transaction(()=>decidePayment(db,{paymentId:b.payment_id,actorId:user.id,status:b.status,response:b.response,now:now()}))});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='payment-explanation-review'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can respond to payment explanations.'});const b=await body(req),belongs=db.prepare('SELECT 1 FROM bill_payment_explanations p JOIN bills bill ON bill.id=p.bill_id WHERE p.id=? AND p.bill_id=? AND bill.group_id=?').get(b.explanation_id,expenseId,groupId);if(!belongs)return json(res,404,{error:'Payment explanation not found.'});return json(res,200,{explanation:transaction(()=>respondPaymentExplanation(db,{explanationId:b.explanation_id,actorId:user.id,response:b.response,now:now()}))});
        }
        if(action==='bills'&&expenseId&&req.method==='GET'&&!subAction){
          const bill=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Bill not found.'});if(membership.role!=='admin'&&!['published','finalized'].includes(bill.status))return json(res,404,{error:'Bill not found.'});return json(res,200,{bill:billSnapshot(db,expenseId)});
        }
        if(action==='bills'&&expenseId&&req.method==='DELETE'&&!subAction){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can delete a bill.'});const bill=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=? AND deleted_at IS NULL').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Bill not found.'});if(bill.status==='processing'||bill.status==='failed')return json(res,409,{error:'A receipt with active or failed OCR processing cannot be deleted. Retry or replace it first.'});const timestamp=now(),key=`${bill.id}.${bill.mime_type==='image/jpeg'?'jpg':bill.mime_type==='image/png'?'png':'pdf'}`;transaction(()=>{const expense=db.prepare('SELECT id FROM expenses WHERE source_bill_id=?').get(expenseId);if(expense){db.prepare('UPDATE expenses SET voided_at=?,updated_at=? WHERE id=?').run(timestamp,timestamp,expense.id);db.prepare("INSERT INTO expense_audit(id,expense_id,actor_id,action,from_version,to_version,before_json,after_json,created_at) VALUES(?,?,?,'updated',1,1,?, ?,?)").run(randomUUID(),expense.id,user.id,JSON.stringify({source_bill_id:expenseId,status:'active'}),JSON.stringify({source_bill_id:expenseId,status:'voided'}),timestamp)}db.prepare('UPDATE bills SET deleted_at=?,updated_at=? WHERE id=?').run(timestamp,timestamp,expenseId);db.prepare("INSERT INTO bill_audit(id,bill_id,actor_id,action,from_version,to_version,snapshot_json,created_at) VALUES(?,?,?,'updated',?,?,?,?)").run(randomUUID(),expenseId,user.id,bill.version,bill.version,JSON.stringify({status:bill.status,deleted_at:timestamp}),timestamp)});try{unlinkSync(resolve(RECEIPT_DIR,key))}catch{}return json(res,200,{removed:true,deleted_at:timestamp});
        }
        if(action==='bills'&&expenseId&&req.method==='GET'&&subAction==='file'){
          const bill=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Receipt not found.'});if(membership.role!=='admin'&&!['published','finalized'].includes(bill.status))return json(res,404,{error:'Receipt not found.'});const safeKey=`${bill.id}.${bill.mime_type==='image/jpeg'?'jpg':bill.mime_type==='image/png'?'png':'pdf'}`;const file=resolve(RECEIPT_DIR,safeKey);try{const bytes=readFileSync(file);res.writeHead(200,{'Content-Type':bill.mime_type,'Content-Length':bytes.length,'Cache-Control':'private, no-store','Content-Disposition':'inline','X-Frame-Options':'SAMEORIGIN','Content-Security-Policy':"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"});return res.end(bytes)}catch(error){if(error.code!=='ENOENT')throw error;console.error('FairShare receipt preview file missing:',{billId:bill.id,code:error.code});return json(res,404,{error:'Receipt file is unavailable.'})}
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='process'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can process receipts.'});const bill=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Bill not found.'});if(!['uploaded','failed'].includes(bill.status))return json(res,409,{error:'Only a new receipt or failed OCR attempt can be processed.'});
          const b=await body(req).catch(()=>({}));
          if(b.engine==='gemini'&&b.cloud_consent!==true)return json(res,400,{error:'Confirm that the receipt image may be sent to Google Gemini before using cloud fallback.'});
          if(!process.env.GEMINI_API_KEY&&(b.engine==='gemini'||b.cloud_consent===true))return json(res,503,{error:'Gemini fallback is unavailable because GEMINI_API_KEY is not configured.'});
          const jobId=randomUUID(),started=now(),extension=bill.mime_type==='image/jpeg'?'jpg':bill.mime_type==='image/png'?'png':'pdf',sourcePath=resolve(RECEIPT_DIR,`${bill.id}.${extension}`);
          transaction(()=>{db.prepare("UPDATE bills SET status='processing',ocr_status='pending',ocr_status_label='processing',ocr_error='',updated_at=? WHERE id=?").run(started,expenseId);db.prepare("INSERT INTO bill_ocr_jobs(id,bill_id,requested_by,status,started_at,created_at) VALUES(?,?,?,'processing',?,?)").run(jobId,expenseId,user.id,started,started);db.prepare("INSERT INTO bill_audit(id,bill_id,actor_id,action,from_version,to_version,snapshot_json,created_at) VALUES(?,?,?,'ocr_started',?,?,?,?)").run(randomUUID(),expenseId,user.id,bill.version,bill.version,JSON.stringify({job_id:jobId}),started)});
          try{
            const manualGemini=b.engine==='gemini'||b.force_gemini===true;
            const automaticGemini=b.cloud_consent===true&&String(process.env.GEMINI_AUTO_FALLBACK||'false').toLowerCase()==='true';
            const extracted=await processReceipt({sourcePath,mime:bill.mime_type,geminiFallback:manualGemini?'manual':(automaticGemini?'auto':false),geminiConsent:manualGemini||automaticGemini,geminiModel:process.env.GEMINI_MODEL||'gemini-2.5-flash'});
            const saved=transaction(()=>saveOcrResult(db,expenseId,user.id,extracted,now()));return json(res,200,{bill:saved,job:{id:jobId,status:extracted.status==='empty'?'empty':'completed',engine:extracted.engine,warnings:extracted.warnings||[],gemini_error:extracted.gemini_error||null}})
          }
          catch(error){console.error('FairShare OCR execution error:',{code:error.code||'UNKNOWN',command:error.command||error.path||'unknown',message:error.message});const failedAt=now(),status=error.status==='unavailable'?'unavailable':'failed',label=status==='unavailable'?'ocr_unavailable':'extraction_failed';transaction(()=>{db.prepare("UPDATE bills SET status='failed',ocr_status=?,ocr_status_label=?,ocr_error=?,updated_at=? WHERE id=?").run(status,label,error.message,failedAt,expenseId);db.prepare("UPDATE bill_ocr_jobs SET status=?,error=?,finished_at=? WHERE id=?").run(status,error.message,failedAt,jobId);db.prepare("INSERT INTO bill_audit(id,bill_id,actor_id,action,from_version,to_version,snapshot_json,created_at) VALUES(?,?,?,'ocr_failed',?,?,?,?)").run(randomUUID(),expenseId,user.id,bill.version,bill.version,JSON.stringify({job_id:jobId,status,error:error.message,code:error.code||'UNKNOWN',command:error.command||error.path||''}),failedAt)});return json(res,status==='unavailable'?503:422,{error:error.message,bill:billSnapshot(db,expenseId),job:{id:jobId,status,error:error.message,code:error.code||'UNKNOWN',command:error.command||error.path||null}})}
        }
        if(action==='bills'&&expenseId&&req.method==='GET'&&subAction==='process'){
          const bill=db.prepare('SELECT id,status,ocr_status,ocr_engine,ocr_error,version,updated_at FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Bill not found.'});if(membership.role!=='admin'&&!['published','finalized'].includes(bill.status))return json(res,404,{error:'Bill not found.'});const job=db.prepare('SELECT id,status,engine,error,started_at,finished_at,created_at FROM bill_ocr_jobs WHERE bill_id=? ORDER BY created_at DESC LIMIT 1').get(expenseId)||null;return json(res,200,{bill,job});
        }
        if(action==='bills'&&expenseId&&req.method==='GET'&&subAction==='history'){
          const bill=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!bill)return json(res,404,{error:'Bill not found.'});if(membership.role!=='admin'&&!['published','finalized'].includes(bill.status))return json(res,404,{error:'Bill not found.'});return json(res,200,{history:db.prepare('SELECT id,actor_id,action,from_version,to_version,snapshot_json,created_at FROM bill_audit WHERE bill_id=? ORDER BY created_at DESC').all(expenseId)});
        }
        if(action==='bills'&&expenseId&&req.method==='PUT'&&!subAction){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can edit bills.'});const current=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!current)return json(res,404,{error:'Bill not found.'});const b=await body(req,500000);if(b.version!==current.version)return json(res,409,{error:'This bill has changed. Refresh before saving.'});const saved=transaction(()=>saveBill(db,{billId:expenseId,items:b.items,restaurant:b.restaurant_name,address:b.restaurant_address,receiptNumber:b.receipt_number,billDate:b.bill_date,billTime:b.bill_time,persons:b.persons,paymentMethod:b.payment_method,paymentReference:b.payment_reference,statedTotal:b.stated_total_paise,reason:b.reason,userId:user.id,now:now()}));return json(res,200,{bill:saved});
        }
        if(action==='bills'&&expenseId&&req.method==='POST'&&subAction==='publish'){
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can publish bills.'});const current=db.prepare('SELECT * FROM bills WHERE id=? AND group_id=?').get(expenseId,groupId);if(!current)return json(res,404,{error:'Bill not found.'});const bodyPayload=await body(req);if(bodyPayload.version!==undefined&&bodyPayload.version!==current.version)return json(res,409,{error:'The saved receipt has changed. Refresh before publishing.'});const published=transaction(()=>{const timestamp=now(),value=publishBill(db,expenseId,user.id,timestamp);ensureBillExpense(groupId,value,user.id,timestamp);initializeSelections(db,expenseId,value.version,getMemberRows(db,groupId).map(m=>m.id),timestamp);activity(groupId,user.id,'bill_published',`${user.name} published ${value.restaurant_name||'a receipt bill'}`);return value});return json(res,200,{bill:published});
        }
        if(action==='balances'&&req.method==='GET'){
          const ledger=getGroupLedger(db,groupId),own=ledger.balances.find(row=>row.id===user.id);
          return json(res,200,{balances:membership.role==='admin'?ledger.balances:ledger.balances.filter(row=>row.id===user.id),
            totals:{paid_paise:ledger.totalPaidPaise,allocated_paise:ledger.totalAllocatedPaise,pending_allocation_paise:ledger.pendingAllocationPaise,net_paise:ledger.netSumPaise},
            own_balance_paise:own?.netPaise||0});
        }
        if(action==='expenses'&&!expenseId&&req.method==='GET'){
          const limitRaw=Number(url.searchParams.get('limit')||50),offsetRaw=Number(url.searchParams.get('offset')||0);
          if(!Number.isInteger(limitRaw)||limitRaw<1||limitRaw>100||!Number.isInteger(offsetRaw)||offsetRaw<0)return json(res,400,{error:'Expense history page is invalid.'});
          const total=db.prepare('SELECT COUNT(*) AS n FROM expenses WHERE group_id=? AND voided_at IS NULL').get(groupId).n;
          const expenses=listGroupExpenses(db,groupId,limitRaw,offsetRaw),next_offset=offsetRaw+expenses.length<total?offsetRaw+expenses.length:null;
          return json(res,200,{expenses,total,next_offset});
        }
        if(action==='expenses'&&!expenseId&&req.method==='POST'){
          const b=await body(req);let result;
          result=transaction(()=>{const created=createExpense(db,{groupId,actorId:user.id,memberRows:getMemberRows(db,groupId),input:b,timestamp:now()});
            if(!created.duplicate)activity(groupId,user.id,'expense_created',`${user.name} added ${created.expense.title}`);
            return created;});
          return json(res,result.duplicate?200:201,result);
        }
        if(action==='expenses'&&expenseId&&req.method==='GET'&&!subAction){
          const expense=getExpense(db,groupId,expenseId);if(!expense)return json(res,404,{error:'Expense not found.'});return json(res,200,{expense});
        }
        if(action==='expenses'&&expenseId&&req.method==='GET'&&subAction==='audit'){
          const expense=getExpense(db,groupId,expenseId);if(!expense)return json(res,404,{error:'Expense not found.'});
          if(membership.role!=='admin'&&expense.created_by!==user.id)return json(res,403,{error:'Only the expense creator or a group admin can view the audit history.'});
          return json(res,200,{history:getExpenseAudits(db,expenseId)});
        }
        if(action==='expenses'&&expenseId&&req.method==='PATCH'&&!subAction){
          const expense=getExpense(db,groupId,expenseId);if(!expense)return json(res,404,{error:'Expense not found.'});
          if(membership.role!=='admin'&&expense.created_by!==user.id)return json(res,403,{error:'Only the expense creator or a group admin can edit it.'});
          const b=await body(req);let updated;
          updated=transaction(()=>{const value=updateExpense(db,{groupId,expenseId,actorId:user.id,memberRows:getExpenseMemberRows(db,groupId,expenseId),input:b,timestamp:now()});
            activity(groupId,user.id,'expense_updated',`${user.name} updated ${value.expense.title}`);return value;});
          return json(res,200,updated);
        }
        if (action==='settings' && req.method==='PATCH') {
          if (membership.role!=='admin') return json(res,403,{error:'Only a group admin can change settings.'});
          const b=await body(req); const name=safeName(b.name,60);
          if(name.length<2) return json(res,400,{error:'Group names need at least two characters.'});
          db.prepare('UPDATE groups SET name=? WHERE id=?').run(name,groupId); activity(groupId,user.id,'updated',`${user.name} updated group settings`);
          return json(res,200,{group:groupSummary(groupId,user.id)});
        }
        if (action==='invite' && req.method==='POST') {
          if (membership.role!=='admin') return json(res,403,{error:'Only a group admin can manage invitations.'});
          const b=await body(req); const oldExpiry=db.prepare('SELECT invite_expires_at FROM groups WHERE id=?').get(groupId)?.invite_expires_at; let expires=b.preserve_expiry===true&&oldExpiry&&oldExpiry>now()?oldExpiry:null;
          if (b.expires_in_days!==undefined && b.expires_in_days!==null) {
            const days=Number(b.expires_in_days); if (![1,7,30].includes(days)) return json(res,400,{error:'Choose an expiry of 1, 7, or 30 days.'});
            expires=new Date(Date.now()+days*86400000).toISOString();
          }
          const code=token(7).replace(/[-_]/g,'').slice(0,8).toUpperCase();
          db.prepare('UPDATE groups SET invite_hash=?,invite_code=?,invite_expires_at=? WHERE id=?').run(hash(code),code,expires,groupId);
          activity(groupId,user.id,'invite_updated',`${user.name} updated the group invitation`);
          return json(res,200,{group:groupSummary(groupId,user.id)});
        }
        if (action==='members' && req.method==='PATCH') {
          if(membership.role!=='admin')return json(res,403,{error:'Only a group admin can transfer ownership.'});
          const b=await body(req);
          const target=db.prepare('SELECT role FROM memberships WHERE group_id=? AND user_id=?').get(groupId,b.user_id);
          if(!target||b.user_id===user.id)return json(res,400,{error:'Choose another active member to receive ownership.'});
          transaction(()=>{
            db.prepare("UPDATE memberships SET role='member' WHERE group_id=? AND user_id=?").run(groupId,user.id);
            db.prepare("UPDATE memberships SET role='admin' WHERE group_id=? AND user_id=?").run(groupId,b.user_id);
            activity(groupId,user.id,'ownership_transferred',`${user.name} transferred group administration`);
          });
          return json(res,200,{group:groupSummary(groupId,user.id)});
        }
        if (action==='members' && req.method==='DELETE') {
          const b=await body(req);
          if(b.user_id===user.id){
            if(membership.role==='admin')return json(res,409,{error:'Transfer ownership to another active member before leaving.'});
            db.prepare('DELETE FROM memberships WHERE group_id=? AND user_id=?').run(groupId,user.id);
            activity(groupId,user.id,'left',`${user.name} left the group`);
            return json(res,200,{left:true,financial_history_preserved:true});
          }
          if (membership.role!=='admin') return json(res,403,{error:'Only a group admin can manage membership.'});
          if (!b.user_id) return json(res,400,{error:'Choose another member to remove.'});
          const target=db.prepare('SELECT u.name,m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.group_id=? AND m.user_id=?').get(groupId,b.user_id);
          if (!target) return json(res,404,{error:'Member not found.'});
          db.prepare('DELETE FROM memberships WHERE group_id=? AND user_id=?').run(groupId,b.user_id); activity(groupId,user.id,'removed',`${target.name} was removed from the group`);
          return json(res,200,{group:groupSummary(groupId,user.id)});
        }
        if (action==='messages' && req.method==='GET') {
          const messages=db.prepare(`SELECT m.id,m.body,m.created_at,u.id user_id,u.name,u.avatar FROM messages m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.created_at DESC LIMIT 60`).all(groupId).reverse();
          return json(res,200,{messages});
        }
        if (action==='messages' && req.method==='POST') {
          if(limited(req,'message',50)) return json(res,429,{error:'You are sending messages too quickly.'});
          const b=await body(req); const message=typeof b.body==='string'?b.body.trim().replace(/[\u0000-\u0008\u000b-\u001f]/g,'').slice(0,1000):'';
          if(!message) return json(res,400,{error:'Write a message before sending.'});
          const messageId=id(),created=now(); db.prepare('INSERT INTO messages(id,group_id,user_id,body,created_at) VALUES(?,?,?,?,?)').run(messageId,groupId,user.id,message,created);
          return json(res,201,{message:{id:messageId,body:message,created_at:created,user_id:user.id,name:user.name,avatar:user.avatar}});
        }
      }
      return json(res,404,{error:'That FairShare endpoint was not found.'});
    }
    if (req.method==='GET') {
      const file=path==='/'?'/index.html':path;
      if(!['/index.html','/styles.css','/expenses.css','/expense-overrides.css','/bills.css','/app.js','/favicon.svg'].includes(file))return json(res,404,{error:'Not found'});
      const full=resolve(ROOT,'public',`.${file}`);
      const { readFileSync, existsSync }=await import('node:fs'); if(!existsSync(full)) return json(res,404,{error:'Not found'});
      const ext=full.split('.').pop(); const types={html:'text/html; charset=utf-8',css:'text/css; charset=utf-8',js:'text/javascript; charset=utf-8',svg:'image/svg+xml'};
      res.writeHead(200,{'Content-Type':types[ext]||'application/octet-stream','Cache-Control':ext==='html'?'no-cache':'public, max-age=3600'}); return res.end(readFileSync(full));
    }
    res.writeHead(405,{Allow:'GET'}); res.end();
  } catch (error) { console.error(error); if(!res.headersSent) json(res,error.status||500,{error:error.status?error.message:'Something went wrong. Please try again.'}); }
}

const server=createServer(handler);
const port=Number(process.env.PORT||3000);
server.listen(port,'0.0.0.0',()=>console.log(`FairShare is running at http://localhost:${port}`));
export { db, server, groupSummary, validAvatar, safeName };
console.log(
  'Gemini API key loaded:',
  Boolean(process.env.GEMINI_API_KEY)
);
