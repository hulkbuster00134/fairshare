import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
async function unusedPort(){const s=netServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p}
async function call(base,path,{method='GET',body,cookie}={}){
  const res=await fetch(base+path,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(cookie?{cookie}:{})},body:body?JSON.stringify(body):undefined});
  const data=await res.json();return {res,data,cookie:res.headers.get('set-cookie')?.split(';')[0]||cookie};
}
const key=()=>randomUUID();
const today=()=>new Date().toISOString().slice(0,10);
function expense(overrides={}){return {title:'Shared groceries',description:'Weekly basics',note:'',expense_date:today(),category:'groceries',total_amount:'10.00',payer_id:null,allocation_method:'custom',allocations:[],idempotency_key:key(),...overrides}}

test('Phase 2 integer ledger allocations, balances, permissions, isolation, and audit',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fairshare-phase2-')),port=await unusedPort(),base=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,env:{...process.env,PORT:String(port),FAIRSHARE_DATA_DIR:dir,NODE_ENV:'test'},stdio:'ignore'});
  t.after(async()=>{if(child.exitCode===null)await new Promise(resolve=>{child.once('exit',resolve);child.kill()});await rm(dir,{recursive:true,force:true})});
  let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/me')).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100))}assert.equal(ready,true,'Phase 2 test server starts');
  const identity=async(name,avatar)=>call(base,'/api/identity',{method:'POST',body:{name,avatar}});
  const admin=await identity('Ari','orbit'),b=await identity('Bea','peach'),c=await identity('Cam','wave'),d=await identity('Dee','ember');
  const groupResponse=await call(base,'/api/groups',{method:'POST',cookie:admin.cookie,body:{name:'Ledger test'}}),gid=groupResponse.data.group.id,code=groupResponse.data.group.invite_code;
  for(const person of [b,c,d])assert.equal((await call(base,'/api/groups/join',{method:'POST',cookie:person.cookie,body:{code}})).res.status,200);
  const ids=[admin.data.user.id,b.data.user.id,c.data.user.id,d.data.user.id],expensePath=`/api/groups/${gid}/expenses`;
  const post=async(who,payload)=>call(base,expensePath,{method:'POST',cookie:who.cookie,body:payload});
  const getBalances=async(who)=>call(base,`/api/groups/${gid}/balances`,{cookie:who.cookie});
  const equal=expense({title:'Group taxi',category:'transportation',total_amount:'1000.00',payer_id:ids[0],allocation_method:'equal',participants:ids.slice(0,3)});
  const equalSaved=await post(admin,equal);assert.equal(equalSaved.res.status,201);assert.equal(equalSaved.data.expense.status,'complete');
  assert.deepEqual(equalSaved.data.expense.allocations.map(row=>row.amount_paise),[33334,33333,33333]);
  const equalReplay=await post(admin,equal);assert.equal(equalReplay.res.status,200);assert.equal(equalReplay.data.duplicate,true);
  const reused=await post(admin,{...equal,title:'Changed title'});assert.equal(reused.res.status,409);
  const custom=expense({title:'Uneven dinner',total_amount:'1000',payer_id:ids[1],allocation_method:'custom',allocations:[
    {user_id:ids[0],amount_paise:10000},{user_id:ids[1],amount_paise:30000},{user_id:ids[2],amount_paise:40000},{user_id:ids[3],amount_paise:20000},
  ]});
  const customSaved=await post(b,custom);assert.equal(customSaved.res.status,201);assert.equal(customSaved.data.expense.status,'complete');
  const individual=expense({title:'Ari personal grocery',total_amount:'4.50',payer_id:ids[0],allocation_method:'individual',allocations:[{user_id:ids[0],amount_paise:450}]});
  const individualSaved=await post(admin,individual);assert.equal(individualSaved.res.status,201);assert.equal(individualSaved.data.expense.allocations[0].amount_paise,450);
  const partial=expense({title:'Dinner pending one item',total_amount:'679.00',payer_id:ids[0],allocation_method:'custom',allocations:[{user_id:ids[1],amount_paise:27900},{user_id:ids[2],amount_paise:30000}]});
  const partialSaved=await post(admin,partial);assert.equal(partialSaved.res.status,201);assert.equal(partialSaved.data.expense.status,'incomplete');assert.equal(partialSaved.data.expense.unallocated_paise,10000);
  const over=expense({title:'Invalid total',total_amount:'10.00',payer_id:ids[0],allocation_method:'custom',allocations:[{user_id:ids[1],amount_paise:1001}]});
  const overResult=await post(admin,over);assert.equal(overResult.res.status,400);
  const outsider=await identity('Outsider','cloud');assert.equal((await post(outsider,expense({payer_id:ids[0],allocation_method:'individual',allocations:[{user_id:ids[0],amount_paise:1000}]}))).res.status,404);
  const memberView=await getBalances(b);assert.equal(memberView.res.status,200);assert.equal(memberView.data.balances.length,1);assert.equal(memberView.data.balances[0].id,ids[1]);
  const adminBalances=await getBalances(admin);assert.equal(adminBalances.data.balances.length,4);assert.equal(adminBalances.data.totals.net_paise,0);
  const expected=new Map([[ids[0],114566],[ids[1],8767],[ids[2],-103333],[ids[3],-20000]]);
  for(const row of adminBalances.data.balances)assert.equal(row.netPaise,expected.get(row.id),`balance for ${row.name}`);
  const room=await call(base,`/api/groups/${gid}`,{cookie:admin.cookie});assert.equal(room.data.group.totals.expenses,4);assert.equal(room.data.group.totals.spending,268350);assert.equal(room.data.group.totals.pending,10000);assert.equal(room.data.group.balance,114566);assert.equal(room.data.group.recent_expenses.length,4);
  const list=await call(base,`${expensePath}?limit=1&offset=1`,{cookie:admin.cookie});assert.equal(list.data.expenses.length,1);assert.equal(list.data.total,4);assert.equal(list.data.next_offset,2);
  const otherGroup=(await call(base,'/api/groups',{method:'POST',cookie:admin.cookie,body:{name:'Separate ledger'}})).data.group;
  const secondExpense=expense({title:'Separate taxi',category:'travel',total_amount:'7.77',payer_id:ids[0],allocation_method:'individual',allocations:[{user_id:ids[0],amount_paise:777}]});
  assert.equal((await call(base,`/api/groups/${otherGroup.id}/expenses`,{method:'POST',cookie:admin.cookie,body:secondExpense})).res.status,201);
  const isolated=await call(base,`/api/groups/${otherGroup.id}/balances`,{cookie:admin.cookie});assert.equal(isolated.data.totals.paid_paise,777);assert.equal((await getBalances(admin)).data.totals.paid_paise,268350);
  const foreignUpdate=await call(base,`/api/groups/${gid}/expenses/${equalSaved.data.expense.id}`,{method:'PATCH',cookie:b.cookie,body:{...equal,version:1}});assert.equal(foreignUpdate.res.status,403);
  const memberExpense=customSaved.data.expense;
  const changed={...custom,title:'Corrected dinner',total_amount:'10.01',version:1,idempotency_key:undefined,allocations:[{user_id:ids[0],amount_paise:1001}]};
  const adminEdit=await call(base,`/api/groups/${gid}/expenses/${memberExpense.id}`,{method:'PATCH',cookie:admin.cookie,body:changed});assert.equal(adminEdit.res.status,200);assert.equal(adminEdit.data.expense.version,2);assert.equal(adminEdit.data.expense.status,'complete');
  const stale=await call(base,`/api/groups/${gid}/expenses/${memberExpense.id}`,{method:'PATCH',cookie:admin.cookie,body:{...changed,version:1}});assert.equal(stale.res.status,409);
  const audit=await call(base,`/api/groups/${gid}/expenses/${memberExpense.id}/audit`,{cookie:admin.cookie});assert.equal(audit.data.history.length,2);assert.equal(JSON.parse(audit.data.history[0].after_json).title,'Corrected dinner');
  const finalBalances=await getBalances(admin);assert.equal(finalBalances.data.totals.net_paise,0);assert.equal(finalBalances.data.totals.paid_paise,169351);assert.equal(finalBalances.data.totals.allocated_paise+finalBalances.data.totals.pending_allocation_paise,169351);
});
