import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
async function unusedPort(){const s=netServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p}
async function call(base,path,{method='GET',body,cookie}={}){
  const res=await fetch(base+path,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(cookie?{cookie}: {})},body:body?JSON.stringify(body):undefined});
  const data=await res.json();const setCookie=res.headers.get('set-cookie');return {res,data,cookie:setCookie?.split(';')[0]||cookie};
}
test('Phase 1 guest identity, group permissions, invite lifecycle, and room discussion',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fairshare-test-')),port=await unusedPort(),base=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,env:{...process.env,PORT:String(port),FAIRSHARE_DATA_DIR:dir,NODE_ENV:'test'},stdio:'ignore'});
  t.after(async()=>{if(child.exitCode===null){await new Promise(resolve=>{child.once('exit',resolve);child.kill()})}await rm(dir,{recursive:true,force:true})});
  let ready=false;for(let i=0;i<80;i++){try{const r=await fetch(base+'/api/me');if(r.ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100))}assert.equal(ready,true,'server starts');
  const anon=await call(base,'/api/me');assert.equal(anon.data.user,null);
  const home=await fetch(base+'/');assert.equal(home.status,200);assert.match(await home.text(),/FairShare/);assert.equal((await fetch(base+'/app.js')).status,200);
  const admin=await call(base,'/api/identity',{method:'POST',body:{name:'Ari Admin',avatar:'orbit'}});assert.equal(admin.res.status,201);assert.match(admin.cookie,/^fairshare_session=/);assert.equal(admin.res.headers.get('set-cookie').includes('HttpOnly'),true);assert.equal(admin.data.recovery_code.replaceAll('-','').length,24);
  const created=await call(base,'/api/groups',{method:'POST',cookie:admin.cookie,body:{name:'MANDHI'}});assert.equal(created.res.status,201);const group=created.data.group;assert.equal(group.role,'admin');assert.equal(group.members.length,1);assert.equal(group.members[0].role,'admin');
  const preview=await call(base,'/api/groups/preview',{method:'POST',cookie:admin.cookie,body:{code:group.invite_code}});assert.equal(preview.res.status,200);assert.equal(preview.data.group.name,'MANDHI');
  const member=await call(base,'/api/identity',{method:'POST',body:{name:'Bea Member',avatar:'peach'}});const joined=await call(base,'/api/groups/join',{method:'POST',cookie:member.cookie,body:{code:group.invite_code}});assert.equal(joined.res.status,200);assert.equal(joined.data.group.role,'member');assert.equal(joined.data.group.member_count,2);
  assert.equal(Object.hasOwn(joined.data.group,'invite_code'),false,'members do not receive admin invitation secrets');
  const forbidden=await call(base,`/api/groups/${group.id}/invite`,{method:'POST',cookie:member.cookie,body:{expires_in_days:7}});assert.equal(forbidden.res.status,403);
  const unauthorized=await call(base,`/api/groups/${group.id}`);assert.equal(unauthorized.res.status,401);
  const message=await call(base,`/api/groups/${group.id}/messages`,{method:'POST',cookie:member.cookie,body:{body:'Dinner at seven?'}});assert.equal(message.res.status,201);assert.equal(message.data.message.body,'Dinner at seven?');
  const room=await call(base,`/api/groups/${group.id}`,{cookie:admin.cookie});assert.equal(room.res.status,200);assert.equal(room.data.group.members.length,2);
  const memberRoom=await call(base,`/api/groups/${group.id}`,{cookie:member.cookie});assert.equal(memberRoom.res.status,200,'ordinary members can open their group dashboard');
  assert.equal((await call(base,`/api/groups/${group.id}/expenses`,{cookie:member.cookie})).res.status,200,'ordinary members can view group expenses');
  assert.equal((await call(base,`/api/groups/${group.id}/bills`,{cookie:member.cookie})).res.status,200,'ordinary members can access published receipt lists');
  const rotated=await call(base,`/api/groups/${group.id}/invite`,{method:'POST',cookie:admin.cookie,body:{expires_in_days:1}});assert.equal(rotated.res.status,200);assert.notEqual(rotated.data.group.invite_code,group.invite_code);
  const oldInvite=await call(base,'/api/groups/preview',{method:'POST',cookie:admin.cookie,body:{code:group.invite_code}});assert.equal(oldInvite.res.status,404);
  const recovered=await call(base,'/api/recover',{method:'POST',body:{code:admin.data.recovery_code}});assert.equal(recovered.res.status,200);const restoredGroups=await call(base,'/api/me',{cookie:recovered.cookie});assert.equal(restoredGroups.data.groups.length,1);
  assert.deepEqual(restoredGroups.data.deleted_groups,[]);const summary=await call(base,`/api/groups/${group.id}`,{cookie:recovered.cookie});assert.equal(summary.data.group.totals.expenses,0);assert.equal(summary.data.group.balance,0,'dashboard figures come from actual empty ledger values');
  const helper=await call(base,'/api/identity',{method:'POST',body:{name:'Casey Co-admin',avatar:'wave'}});await call(base,'/api/groups/join',{method:'POST',cookie:helper.cookie,body:{code:rotated.data.group.invite_code}});
  assert.equal((await call(base,`/api/groups/${group.id}`,{method:'DELETE',cookie:member.cookie,body:{}})).res.status,403,'members cannot delete groups');
  const transfer=await call(base,`/api/groups/${group.id}/members`,{method:'PATCH',cookie:recovered.cookie,body:{user_id:member.data.user.id}});assert.equal(transfer.res.status,200);assert.equal(transfer.data.group.role,'member','ownership transfer updates the acting admin role');
  const newAdminMe=await call(base,'/api/me',{cookie:member.cookie});assert.equal(newAdminMe.data.groups[0].role,'admin');
  const left=await call(base,`/api/groups/${group.id}/leave`,{method:'POST',cookie:recovered.cookie,body:{}});assert.equal(left.res.status,200);assert.equal((await call(base,'/api/me',{cookie:recovered.cookie})).data.groups.length,0,'member leave removes the group from navigation');
  const deleted=await call(base,`/api/groups/${group.id}`,{method:'DELETE',cookie:member.cookie,body:{reason:'Testing restore path'}});assert.equal(deleted.res.status,200);const withDeleted=await call(base,'/api/me',{cookie:member.cookie});assert.equal(withDeleted.data.groups.length,0);assert.equal(withDeleted.data.deleted_groups[0].id,group.id,'admins can discover groups that are restorable');
  assert.equal((await call(base,`/api/groups/${group.id}/restore`,{method:'POST',cookie:helper.cookie,body:{}})).res.status,403,'restoration is admin-authorized');
  const restored=await call(base,`/api/groups/${group.id}/restore`,{method:'POST',cookie:member.cookie,body:{}});assert.equal(restored.res.status,200);assert.equal((await call(base,'/api/me',{cookie:member.cookie})).data.groups[0].id,group.id,'restored group reappears in the dashboard data');
});

test('authenticated application navigation has only Dashboard and My Groups',async()=>{
  const app=await readFile(join(root,'public','app.js'),'utf8');
  assert.match(app,/const tabs=\[\['dashboard','Dashboard'\],\['groups','My Groups'\]\]/);
  assert.doesNotMatch(app,/data-dashboard-tab="(?:expenses|scan|settlements|activity)"/);
  assert.match(app,/Recent expense activity/);
});
