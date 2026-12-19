import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseReceiptText, processReceipt, OCR_BINARIES, resolveOcrBinaries } from '../lib/ocr.mjs';
import { billPaymentSummary, provisionalBillLiabilities } from '../lib/claims.mjs';
import { writeFile } from 'node:fs/promises';

const root=fileURLToPath(new URL('../',import.meta.url));
async function unusedPort(){const s=netServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p}
async function jsonCall(base,path,{method='GET',body,cookie}={}){const res=await fetch(base+path,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(cookie?{cookie}:{})},body:body?JSON.stringify(body):undefined});return {res,data:await res.json(),cookie:res.headers.get('set-cookie')?.split(';')[0]||cookie}}
async function upload(base,path,file,{cookie,name,mime}={}){const res=await fetch(base+path,{method:'POST',headers:{cookie,'Content-Type':mime,'X-File-Name':encodeURIComponent(name)},body:file});return {res,data:await res.json()}}
const jpeg=()=>Buffer.from([0xff,0xd8,0xff,0xc0,0,11,8,0,1,0,1,1,1,0x11,0,0xff,0xda,0,8,1,1,0,0,0x3f,0,0,0xff,0xd9]);
const png=()=>{const b=Buffer.alloc(45);Buffer.from([137,80,78,71,13,10,26,10]).copy(b);b.writeUInt32BE(13,8);b.write('IHDR',12,'ascii');b.writeUInt32BE(10,16);b.writeUInt32BE(10,20);b.writeUInt32BE(0,33);b.write('IEND',37,'ascii');return b};
const pdf=()=>Buffer.from('%PDF-1.4\n%%EOF\n');
const path=(gid)=>`/api/groups/${gid}/bills`;

test('a zero bill liability is not counted as a received payment',()=>{
 const summary=billPaymentSummary({prepare:()=>({all:()=>[]})},'bill',1,'member',{total_paise:0});
 assert.equal(summary.confirmed_paise,0);assert.equal(summary.outstanding_paise,0);assert.equal(summary.status,'not_paid');
});

test('provisional bill estimates include proportional charges for submitted members only',()=>{
 const estimates=provisionalBillLiabilities([
  {item_type:'item',amount_paise:2000},{item_type:'item',amount_paise:3000},
  {item_type:'tax',amount_paise:500,tax_included:0},{item_type:'charge',amount_paise:100,tax_included:0},
 ],[
  {user_id:'member-a',status:'submitted',claims:[{amount_paise:2000}]},
  {user_id:'member-b',status:'awaiting',claims:[]},
  {user_id:'member-c',status:'submitted',claims:[{amount_paise:3000}]},
 ]);
 assert.deepEqual(estimates.get('member-a'),{food_paise:2000,tax_paise:200,charges_paise:40,discount_paise:0,total_paise:2240});
 assert.deepEqual(estimates.get('member-c'),{food_paise:3000,tax_paise:300,charges_paise:60,discount_paise:0,total_paise:3360});
 assert.equal(estimates.has('member-b'),false);
});

test('provisional estimates exclude included tax and remain unknown without a food allocation base',()=>{
 const estimates=provisionalBillLiabilities([
  {item_type:'item',amount_paise:1000},{item_type:'tax',amount_paise:50,tax_included:1},
  {item_type:'tax',amount_paise:100,tax_included:0},{item_type:'discount',amount_paise:-100},
 ],[{user_id:'member-a',status:'submitted',claims:[{amount_paise:1000}]}]);
 assert.deepEqual(estimates.get('member-a'),{food_paise:1000,tax_paise:100,charges_paise:0,discount_paise:100,total_paise:1000});
 const unknown=provisionalBillLiabilities([{item_type:'charge',amount_paise:100}],[{user_id:'member-a',status:'submitted',claims:[]}]);
 assert.equal(unknown.get('member-a'),null);
});

test('OCR parser reads integer rupees, bill totals, receipt metadata, and included tax labels',()=>{
 const parsed=parseReceiptText('Purple Table\nReceipt No: A-42\nDate: 15/12/2026\nMasala Dosa 2 x 80 = 160\nCGST included 5\nSubtotal 160\nGrand Total 165',90);
 assert.equal(parsed.fields.restaurant_name,'Purple Table');assert.equal(parsed.fields.receipt_number,'A-42');assert.equal(parsed.fields.bill_date,'2026-12-15');assert.equal(parsed.fields.stated_total_paise,16500);assert.equal(parsed.items.find(x=>x.item_type==='item')?.label,'Masala Dosa');assert.equal(parsed.items.find(x=>x.item_type==='item')?.quantity_milli,2000);assert.equal(parsed.items.find(x=>x.item_type==='item')?.unit_price_paise,8000);assert.ok(parsed.items.some(x=>x.item_type==='tax'&&x.tax_included));
});

test('OCR paths honor environment overrides and Windows defaults',()=>{
 const explicit=resolveOcrBinaries({TESSERACT_CMD:'custom-tess.exe',PDFTOPPM_CMD:'custom-pdftoppm.exe'},'win32');assert.equal(explicit.tesseract,'custom-tess.exe');assert.equal(explicit.pdftoppm,'custom-pdftoppm.exe');
 if(process.platform==='win32'){assert.equal(OCR_BINARIES.tesseract,'C:\\Program Files\\Tesseract-OCR\\tesseract.exe');assert.ok(OCR_BINARIES.pdftoppm==='pdftoppm'||OCR_BINARIES.pdftoppm.toLowerCase().endsWith('pdftoppm.exe'))}
});
test('OCR runs an actual image through configured Tesseract without Poppler',async t=>{
 if(process.platform!=='win32'||!OCR_BINARIES.tesseract.toLowerCase().endsWith('tesseract.exe'))return t.skip('Windows Tesseract installation not available');
 const dir=await mkdtemp(join(tmpdir(),'fairshare-real-ocr-'));t.after(()=>rm(dir,{recursive:true,force:true}));const image=join(dir,'receipt.png');
 const ps=`Add-Type -AssemblyName System.Drawing;$b=New-Object Drawing.Bitmap(1200,600);$g=[Drawing.Graphics]::FromImage($b);$g.Clear([Drawing.Color]::White);$f=New-Object Drawing.Font('Arial',26);$y=20;foreach($line in @('Urban Bistro','Chicken Biryani 2 x 260 520','Paneer Butter Masala 1 x 240 240','Garlic Naan 4 x 50 200','Lime Soda 3 x 40 120','Chocolate Brownie 1 x 180 180','Subtotal 1260','CGST 31.50','SGST 31.50','Grand Total 1323')){$g.DrawString($line,$f,[Drawing.Brushes]::Black,20,$y);$y+=52};$b.Save('${image.replaceAll("'","''")}',[Drawing.Imaging.ImageFormat]::Png);$g.Dispose();$f.Dispose();$b.Dispose()`;
 const {execFileSync}=await import('node:child_process');execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps]);
 const result=await processReceipt({sourcePath:image,mime:'image/png',tesseract:OCR_BINARIES.tesseract,pdfToPpm:join(dir,'must-not-run.exe')});assert.equal(result.engine,'tesseract');assert.equal(result.fields.restaurant_name,'Urban Bistro');assert.deepEqual(result.items.filter(x=>x.item_type==='item').map(x=>[x.label,x.quantity_milli,x.unit_price_paise,x.amount_paise]),[['Chicken Biryani',2000,26000,52000],['Paneer Butter Masala',1000,24000,24000],['Garlic Naan',4000,5000,20000],['Lime Soda',3000,4000,12000],['Chocolate Brownie',1000,18000,18000]]);assert.equal(result.fields.subtotal_paise,126000);assert.deepEqual(result.items.filter(x=>x.item_type==='tax').map(x=>[x.label,x.amount_paise]),[['CGST',3150],['SGST',3150]]);assert.equal(result.fields.stated_total_paise,132300);
});

test('tabular OCR rows and named dates populate the complete receipt fields',()=>{
 const receipt=`The Urban Bistro
No. 12, IT Park Road, Kakkanad,
Kochi - 682030, Kerala
Bill No : UB/2026/01457 Date : 17-Dec-2026
Time : 08:14 PM Persons : 4
SI Item Name Qty Rate Amount
1 Chicken Biryani 2 260.00 520.00
2 Paneer Butter Masala 1 240.00 240.00
3 Garlic Naan 4 50.00 200.00
4 Lime Soda 3 40.00 120.00
5 Chocolate Brownie 1 180.00 180.00
Sub Total = 1,260.00
CGST @ 2.5% = 31.50
SGST @ 2.5% = 31.50
Grand Total ~ 1,323.00
Payment Mode : UPI
UPI Ref No : 635478921045`;
 const parsed=parseReceiptText(receipt,90),food=parsed.items.filter(item=>item.item_type==='item');
 assert.deepEqual(food.map(item=>[item.label,item.quantity_milli,item.unit_price_paise,item.amount_paise]),[['Chicken Biryani',2000,26000,52000],['Paneer Butter Masala',1000,24000,24000],['Garlic Naan',4000,5000,20000],['Lime Soda',3000,4000,12000],['Chocolate Brownie',1000,18000,18000]]);
 assert.deepEqual(parsed.items.filter(item=>item.item_type==='tax').map(item=>[item.label,item.amount_paise,item.tax_rate_bps]),[['CGST',3150,250],['SGST',3150,250]]);
 assert.deepEqual(parsed.fields,{restaurant_name:'The Urban Bistro',restaurant_address:'No. 12, IT Park Road, Kakkanad, Kochi - 682030, Kerala',receipt_number:'UB/2026/01457',bill_date:'2026-12-17',bill_time:'20:14',persons:4,payment_method:'UPI',payment_reference:'635478921045',subtotal_paise:126000,stated_total_paise:132300});
 assert.deepEqual(parsed.warnings,[]);
});

test('incomplete table rows remain visible for admin correction',()=>{
 const parsed=parseReceiptText('Cafe\nItem Description Qty Rate Amount\n1 Vegetable Curry 2 150.00\nSubtotal 300\nGrand Total 300',90);
 const item=parsed.items.find(row=>row.item_type==='item');
 assert.ok(item);assert.equal(item.label,'Vegetable Curry');assert.equal(item.quantity_milli,2000);assert.equal(item.amount_paise,30000);assert.match(item.uncertainty,/Incomplete item row/);
});

test('Urban Bistro receipt OCR creates a reviewable draft, publishes, and reconciles member liabilities',async t=>{
 const fixture=join(root,'data','receipts','0646080859d0a2cbc9cc560f51333507.png');
 if(!existsSync(fixture))return t.skip('Local Urban Bistro receipt fixture is unavailable');
 const probe=process.platform==='win32'?null:spawnSync(OCR_BINARIES.tesseract,['--list-langs'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}),tesseractAvailable=process.platform==='win32'?existsSync(OCR_BINARIES.tesseract):!!probe&&!probe.error&&probe.status===0&&/\beng\b/.test(probe.stdout);
 if(!tesseractAvailable)return t.skip('Tesseract with English language data is unavailable');
 const dir=await mkdtemp(join(tmpdir(),'fairshare-urban-bistro-')),port=await unusedPort(),base=`http://127.0.0.1:${port}`;
 const child=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,env:{...process.env,PORT:String(port),FAIRSHARE_DATA_DIR:dir,NODE_ENV:'test',TESSERACT_CMD:OCR_BINARIES.tesseract},stdio:'ignore'});
 t.after(async()=>{if(child.exitCode===null)await new Promise(resolve=>{child.once('exit',resolve);child.kill()});await rm(dir,{recursive:true,force:true})});
 let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/me')).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100))}assert.equal(ready,true);
 const identity=async name=>jsonCall(base,'/api/identity',{method:'POST',body:{name,avatar:'orbit'}}),admin=await identity('Urban Bistro admin'),members=await Promise.all([identity('Urban Bistro member 1'),identity('Urban Bistro member 2'),identity('Urban Bistro member 3')]);
 const group=(await jsonCall(base,'/api/groups',{method:'POST',cookie:admin.cookie,body:{name:'Urban Bistro dinner'}})).data.group;
 for(const member of members)assert.equal((await jsonCall(base,'/api/groups/join',{method:'POST',cookie:member.cookie,body:{code:group.invite_code}})).res.status,200);
 const bills=path(group.id),receipt=await upload(base,bills,await readFile(fixture),{cookie:admin.cookie,name:'urban-bistro.png',mime:'image/png'});assert.equal(receipt.res.status,201);
 const extraction=await jsonCall(base,`${bills}/${receipt.data.bill.id}/process`,{method:'POST',cookie:admin.cookie,body:{}});assert.equal(extraction.res.status,200,extraction.data.error);
 const extracted=extraction.data.bill,food=extracted.items.filter(item=>item.item_type==='item');
 assert.deepEqual(food.map(item=>[item.label,item.quantity_milli,item.unit_price_paise,item.amount_paise]),[['Chicken Biryani',2000,26000,52000],['Paneer Butter Masala',1000,24000,24000],['Garlic Naan',4000,5000,20000],['Lime Soda',3000,4000,12000],['Chocolate Brownie',1000,18000,18000]]);
 assert.deepEqual(extracted.items.filter(item=>item.item_type==='tax').map(item=>[item.label,item.amount_paise,item.tax_rate_bps]),[['CGST',3150,250],['SGST',3150,250]]);
 assert.deepEqual([extracted.restaurant_name,extracted.receipt_number,extracted.bill_date,extracted.bill_time,extracted.persons,extracted.restaurant_address,extracted.payment_method,extracted.payment_reference,extracted.subtotal_paise,extracted.stated_total_paise],['The Urban Bistro','UB/2026/01457','2026-12-17','20:14',4,'No. 12, IT Park Road, Kakkanad, Kochi - 682030, Kerala','UPI','635478921045',126000,132300]);
 assert.ok(extracted.ocr_result.words.some(word=>Number.isInteger(word.left)&&Number.isInteger(word.top)&&word.confidence>0),'OCR word positions and confidence are retained for review');
 assert.ok(food.some(item=>item.uncertainty),'Low-confidence OCR items are highlighted for admin review');
 const blocked=await jsonCall(base,`${bills}/${receipt.data.bill.id}/publish`,{method:'POST',cookie:admin.cookie,body:{version:extracted.version}});assert.equal(blocked.res.status,400,'unreviewed OCR uncertainty cannot be published');
 const draft=await jsonCall(base,`${bills}/${receipt.data.bill.id}`,{method:'PUT',cookie:admin.cookie,body:{version:extracted.version,restaurant_name:extracted.restaurant_name,restaurant_address:extracted.restaurant_address,receipt_number:extracted.receipt_number,bill_date:extracted.bill_date,bill_time:extracted.bill_time,persons:extracted.persons,payment_method:extracted.payment_method,payment_reference:extracted.payment_reference,stated_total_paise:extracted.stated_total_paise,items:extracted.items.map(item=>({...item,uncertainty:''}))}});
 assert.equal(draft.res.status,200,draft.data.error);assert.equal(draft.data.bill.subtotal_paise,126000);assert.equal(draft.data.bill.restaurant_address,extracted.restaurant_address);assert.equal(draft.data.bill.bill_time,'20:14');assert.equal(draft.data.bill.persons,4);assert.equal(draft.data.bill.payment_reference,'635478921045');
 const published=await jsonCall(base,`${bills}/${receipt.data.bill.id}/publish`,{method:'POST',cookie:admin.cookie,body:{version:draft.data.bill.version}});assert.equal(published.res.status,200,published.data.error);
 const bill=published.data.bill,items=bill.items.filter(item=>item.item_type==='item'),taxes=bill.items.filter(item=>item.item_type==='tax');
 assert.equal(items.reduce((sum,item)=>sum+item.amount_paise,0),126000);assert.equal(items.reduce((sum,item)=>sum+item.amount_paise,0)+taxes.reduce((sum,item)=>sum+item.amount_paise,0),132300);
 const submit=(person,claims,extra={})=>jsonCall(base,`${bills}/${bill.id}/selection`,{method:'POST',cookie:person.cookie,body:{version:bill.version,claims,idempotency_key:randomUUID(),...extra}});
 assert.equal((await submit(admin,items.map(item=>({bill_item_id:item.id,allocation_method:'quantity',quantity_milli:item.quantity_milli})))).res.status,201);
 for(const member of members)assert.equal((await submit(member,[],{none_consumed:true,none_reason:'attended_no_order'})).res.status,201);
 const policies=Object.fromEntries(taxes.map(item=>[item.id,{policy:'proportional'}]));
 const finalized=await jsonCall(base,`${bills}/${bill.id}/finalize`,{method:'POST',cookie:admin.cookie,body:{version:bill.version,policies,unclaimed_allocations:[],reason:'Reviewed item selections and receipt taxes.'}});
 assert.equal(finalized.res.status,200,finalized.data.error);assert.equal(finalized.data.total_paise,132300);assert.equal(finalized.data.liabilities.reduce((sum,row)=>sum+row.total_paise,0),132300);
});

test('OCR reports exact missing executables; images never start pdftoppm',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'fairshare-ocr-path-'));t.after(()=>rm(dir,{recursive:true,force:true}));const image=join(dir,'in.jpg');await writeFile(image,jpeg());const missingTess=join(dir,'missing-tesseract.exe'),missingPdf=join(dir,'missing-pdftoppm.exe');
 await assert.rejects(()=>processReceipt({sourcePath:image,mime:'image/jpeg',tesseract:missingTess,pdfToPpm:missingPdf}),e=>e.code==='ENOENT'&&e.command===missingTess&&e.message.includes(missingTess));
 const pdf=join(dir,'in.pdf');await writeFile(pdf,'%PDF-1.4\n%%EOF\n');await assert.rejects(()=>processReceipt({sourcePath:pdf,mime:'application/pdf',tesseract:missingTess,pdfToPpm:missingPdf}),e=>e.code==='ENOENT'&&e.command===missingPdf&&e.message.includes(missingPdf));
});

test('Phase 3 receipt upload security, OCR state, integer edits, draft and publish access',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'fairshare-phase3-')),port=await unusedPort(),base=`http://127.0.0.1:${port}`;
 const child=spawn(process.execPath,[join(root,'server.mjs')],{cwd:root,env:{...process.env,PORT:String(port),FAIRSHARE_DATA_DIR:dir,NODE_ENV:'test',TESSERACT_CMD:join(dir,'missing-tesseract.exe')},stdio:'ignore'});
 t.after(async()=>{if(child.exitCode===null)await new Promise(resolve=>{child.once('exit',resolve);child.kill()});await rm(dir,{recursive:true,force:true})});
 let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/me')).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100))}assert.equal(ready,true);
 const identity=async name=>jsonCall(base,'/api/identity',{method:'POST',body:{name,avatar:'orbit'}});
 const admin=await identity('Receipt admin'),member=await identity('Receipt member'),cam=await identity('Receipt cam'),dee=await identity('Receipt dee');
 const group=(await jsonCall(base,'/api/groups',{method:'POST',cookie:admin.cookie,body:{name:'Bills'}})).data.group;
 for(const person of [member,cam,dee])assert.equal((await jsonCall(base,'/api/groups/join',{method:'POST',cookie:person.cookie,body:{code:group.invite_code}})).res.status,200);
 const bills=path(group.id);
 assert.equal((await upload(base,bills,jpeg(),{cookie:member.cookie,name:'no.jpg',mime:'image/jpeg'})).res.status,403,'members cannot upload');
 assert.equal((await upload(base,bills,Buffer.alloc(12),{cookie:admin.cookie,name:'bad.gif',mime:'image/gif'})).res.status,400);
 assert.equal((await upload(base,bills,Buffer.alloc(12),{cookie:admin.cookie,name:'wrong.png',mime:'image/png'})).res.status,400,'bad signature rejected');
 assert.equal((await upload(base,bills,Buffer.alloc(10*1024*1024+1),{cookie:admin.cookie,name:'large.jpg',mime:'image/jpeg'})).res.status,413);
 assert.equal((await upload(base,bills,Buffer.from('%PDF-1.4'),{cookie:admin.cookie,name:'broken.pdf',mime:'application/pdf'})).res.status,400,'truncated PDF rejected');
 const jpg=await upload(base,bills,jpeg(),{cookie:admin.cookie,name:'../dinner.jpg',mime:'image/jpeg'});assert.equal(jpg.res.status,201);assert.equal(jpg.data.bill.status,'uploaded');assert.equal(jpg.data.bill.original_name,'.._dinner.jpg');
 const previewPath=`${bills}/${jpg.data.bill.id}/file`,preview=await fetch(base+previewPath,{headers:{cookie:admin.cookie}});assert.equal(preview.status,200,'admin can preview the privately stored upload');assert.equal(preview.url,base+previewPath,'preview request stays on the server port that served the app');assert.equal(preview.headers.get('content-type'),'image/jpeg');assert.equal(preview.headers.get('x-frame-options'),'SAMEORIGIN');assert.match(preview.headers.get('content-security-policy'),/frame-ancestors 'self'/);assert.equal(preview.headers.get('cache-control'),'private, no-store');assert.deepEqual(Buffer.from(await preview.arrayBuffer()),jpeg());
 assert.equal((await fetch(base+previewPath,{headers:{cookie:member.cookie}})).status,404,'unpublished receipt previews remain hidden from group members');
 assert.equal((await upload(base,bills,jpeg(),{cookie:admin.cookie,name:'again.jpg',mime:'image/jpeg'})).res.status,409,'same group duplicate detected by SHA-256');
 const memberDraft=await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{cookie:member.cookie});assert.equal(memberDraft.res.status,404,'draft is hidden from members');
 const processOCR=await jsonCall(base,`${bills}/${jpg.data.bill.id}/process`,{method:'POST',cookie:admin.cookie,body:{}});assert.equal(processOCR.res.status,503,'forced OCR executable failure is reported independently');assert.equal(processOCR.data.bill.ocr_status,'unavailable');
 const previewAfterOCR=await fetch(base+previewPath,{headers:{cookie:admin.cookie}});assert.equal(previewAfterOCR.status,200,'OCR success or failure does not determine original-image availability');assert.deepEqual(Buffer.from(await previewAfterOCR.arrayBuffer()),jpeg());
 const processingState=await jsonCall(base,`${bills}/${jpg.data.bill.id}/process`,{cookie:admin.cookie});assert.ok(['completed','failed','unavailable','empty'].includes(processingState.data.job.status));
 assert.equal((await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{method:'DELETE',cookie:admin.cookie})).res.status,409,'receipt cannot be replaced after OCR starts');
 const editorItems=[
  {item_type:'item',label:'Rice',quantity_milli:1500,unit_price_paise:5000,amount_paise:7500},
  {item_type:'item',label:'Curry',quantity_milli:1000,unit_price_paise:3000,amount_paise:3000},
  {item_type:'item',label:'Porotta',quantity_milli:1000,unit_price_paise:2100,amount_paise:2100},
  {item_type:'item',label:'Shared soup',quantity_milli:3000,unit_price_paise:1000,amount_paise:3000},
  {item_type:'tax',label:'GST',quantity_milli:1000,unit_price_paise:500,amount_paise:500},
  {item_type:'charge',label:'Packaging',quantity_milli:1000,unit_price_paise:200,amount_paise:200},
  {item_type:'discount',label:'Coupon',quantity_milli:1000,unit_price_paise:200,amount_paise:-200},
 ];
 const payload={version:1,restaurant_name:'Purple Table',receipt_number:'R-19',bill_date:'2026-12-15',stated_total_paise:16100,items:editorItems,reason:''};
 const saved=await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{method:'PUT',cookie:member.cookie,body:payload});assert.equal(saved.res.status,403,'member cannot edit');
 const draft=await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{method:'PUT',cookie:admin.cookie,body:payload});assert.equal(draft.res.status,200);assert.equal(draft.data.bill.status,'draft');assert.equal(draft.data.bill.subtotal_paise,15600);assert.equal(draft.data.bill.version,2);
 const invalidEdit=await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{method:'PUT',cookie:admin.cookie,body:{...payload,version:2,items:[{...editorItems[0],amount_paise:7501}]}});assert.equal(invalidEdit.res.status,400,'line calculations stay exact in integer paise');
 const mismatch=await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{method:'PUT',cookie:admin.cookie,body:{...payload,version:2,stated_total_paise:12000}});assert.equal(mismatch.res.status,400,'discrepancy needs reason');
 const edited=await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{method:'PUT',cookie:admin.cookie,body:{...payload,version:2,items:[editorItems[0],editorItems[2],editorItems[3],editorItems[4],editorItems[5],editorItems[6]],stated_total_paise:13100,reason:'Removed incorrectly read curry'}});assert.equal(edited.res.status,200);assert.equal(edited.data.bill.version,3);assert.equal(edited.data.bill.items.length,6,'items can be removed from edited draft');
 const history=await jsonCall(base,`${bills}/${jpg.data.bill.id}/history`,{cookie:admin.cookie});assert.equal(history.data.history.length,5);
 assert.equal((await jsonCall(base,`${bills}/${jpg.data.bill.id}/publish`,{method:'POST',cookie:member.cookie,body:{}})).res.status,403);
 const published=await jsonCall(base,`${bills}/${jpg.data.bill.id}/publish`,{method:'POST',cookie:admin.cookie,body:{}});assert.equal(published.res.status,200);assert.equal(published.data.bill.status,'published');const retriedPublish=await jsonCall(base,`${bills}/${jpg.data.bill.id}/publish`,{method:'POST',cookie:admin.cookie,body:{}});assert.equal(retriedPublish.res.status,409,'retry cannot create a second published bill');
 const groupAfterPublish=await jsonCall(base,`/api/groups/${group.id}`,{cookie:member.cookie});const visibleBill=groupAfterPublish.data.group.bills.find(b=>b.id===jpg.data.bill.id);assert.equal(visibleBill.status,'published');assert.equal(visibleBill.stated_total_paise,13100);assert.ok(visibleBill.published_at,'published bill list includes its publication date');assert.equal(groupAfterPublish.data.group.totals.spending,13100,'a published bill is recorded once in group spending');assert.equal(groupAfterPublish.data.group.totals.expenses,1,'a published bill creates one expense history record');assert.equal((await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{method:'DELETE',cookie:member.cookie})).res.status,403,'members cannot delete bills');
 const view=await jsonCall(base,`${bills}/${jpg.data.bill.id}`,{cookie:member.cookie});assert.equal(view.res.status,200);assert.equal(view.data.bill.items.length,6,'published bill exposes the reviewed version');
 const lateMember=await identity('Late receipt member');assert.equal((await jsonCall(base,'/api/groups/join',{method:'POST',cookie:lateMember.cookie,body:{code:group.invite_code}})).res.status,200);
 const memberReceipts=await jsonCall(base,bills,{cookie:lateMember.cookie});assert.equal(memberReceipts.res.status,200);assert.ok(memberReceipts.data.bills.some(row=>row.id===jpg.data.bill.id),'members can access the group scanner receipt list');
 const lateSelection=await jsonCall(base,`${bills}/${jpg.data.bill.id}/selection`,{cookie:lateMember.cookie});assert.equal(lateSelection.res.status,200,'new members receive a selection record for an already-published receipt');assert.equal(lateSelection.data.items.length,6,'new members can inspect extracted receipt items');
 const billId=jpg.data.bill.id,version=published.data.bill.version,claimPath=`${bills}/${billId}/selection`,adminMemberId=admin.data.user.id,memberId=member.data.user.id,camId=cam.data.user.id,deeId=dee.data.user.id;
 const deadline=new Date(Date.now()+60*60*1000).toISOString();assert.equal((await jsonCall(base,`${bills}/${billId}/deadline`,{method:'PATCH',cookie:admin.cookie,body:{version,deadline}})).res.status,200);
 assert.equal((await jsonCall(base,`${bills}/${billId}/settlement`,{cookie:member.cookie})).res.status,403,'only admins can see every member and payment explanation');
 const items=published.data.bill.items, rice=items.find(i=>i.label==='Rice'),porotta=items.find(i=>i.label==='Porotta'),soup=items.find(i=>i.label==='Shared soup'),tax=items.find(i=>i.label==='GST'),fee=items.find(i=>i.label==='Packaging'),discount=items.find(i=>i.label==='Coupon');
 const choose=(who,claims,extra={})=>jsonCall(base,claimPath,{method:'POST',cookie:who.cookie,body:{version,claims,idempotency_key:randomUUID(),...extra}});
 const adminSelection={version,claims:[{bill_item_id:rice.id,allocation_method:'quantity',quantity_milli:750},{bill_item_id:soup.id,allocation_method:'quantity',quantity_milli:1000}],idempotency_key:randomUUID()};
 const adminSubmission=await jsonCall(base,claimPath,{method:'POST',cookie:admin.cookie,body:adminSelection});assert.equal(adminSubmission.res.status,201);
 const replay=await jsonCall(base,claimPath,{method:'POST',cookie:admin.cookie,body:adminSelection});assert.equal(replay.res.status,200);assert.equal(replay.data.duplicate,true);
 const keyReuse=await jsonCall(base,claimPath,{method:'POST',cookie:admin.cookie,body:{...adminSelection,claims:[{bill_item_id:rice.id,allocation_method:'amount',amount_paise:1}]}});assert.equal(keyReuse.res.status,409);
 const overClaim=await choose(member,[{bill_item_id:rice.id,allocation_method:'quantity',quantity_milli:1000},{bill_item_id:soup.id,allocation_method:'quantity',quantity_milli:1000}]);assert.equal(overClaim.res.status,400,'the rice item cannot be over-allocated');
 const memberSelection=await choose(member,[{bill_item_id:rice.id,allocation_method:'quantity',quantity_milli:750},{bill_item_id:soup.id,allocation_method:'quantity',quantity_milli:1000}],{explanation:'Shared the soup with Cam.'});assert.equal(memberSelection.res.status,201);assert.equal(memberSelection.data.selection.explanation,'Shared the soup with Cam.');
 const camSelection=await choose(cam,[{bill_item_id:soup.id,allocation_method:'quantity',quantity_milli:1000}]);assert.equal(camSelection.res.status,201,'three members can claim portions of shared soup');
 const preFinalRoom=await jsonCall(base,`/api/groups/${group.id}`,{cookie:admin.cookie}),preFinalBill=preFinalRoom.data.group.bill_collections.find(x=>x.id===billId),preFinalMember=preFinalBill.selections.find(s=>s.user_id===memberId),awaitingMember=preFinalBill.selections.find(s=>s.user_id===deeId);assert.equal(preFinalBill.finalized,false);assert.ok(preFinalMember.provisional_liability?.total_paise>0,'a submitted member receives a provisional amount before unrelated selections arrive');assert.equal(awaitingMember.status,'awaiting');assert.equal(awaitingMember.provisional_liability,null,'pending selections do not appear as zero payable');assert.equal(preFinalBill.collected_paise,0);assert.equal(preFinalBill.outstanding_paise,null,'outstanding stays unverified until allocation finalization');
 const noneSelection=await choose(dee,[],{none_consumed:true,none_reason:'did_not_attend',explanation:''});assert.equal(noneSelection.res.status,201);assert.equal(noneSelection.data.selection.status,'none_consumed');assert.equal(noneSelection.data.selection.none_reason,'did_not_attend');
 assert.equal((await choose(lateMember,[],{none_consumed:true,none_reason:'did_not_attend'})).res.status,201,'late member can submit a selection for the published receipt');
 const reminder=await jsonCall(base,`${bills}/${billId}/reminders`,{method:'POST',cookie:admin.cookie,body:{kind:'selection',user_id:memberId}});assert.equal(reminder.data.delivery,'in_app');const memberView=await jsonCall(base,claimPath,{cookie:member.cookie});assert.equal(memberView.data.reminder.kind,'selection');
 const beforeReview=await jsonCall(base,`${bills}/${billId}/settlement`,{cookie:admin.cookie});assert.equal(beforeReview.data.selections.find(s=>s.user_id===memberId).explanation,'Shared the soup with Cam.');const disputed=await jsonCall(base,claimPath,{method:'POST',cookie:member.cookie,body:{version,dispute:true,reason:'One rice quantity is incorrect.'}});assert.equal(disputed.res.status,200);const dashboardWithDispute=await jsonCall(base,`${bills}/${billId}/settlement`,{cookie:admin.cookie});assert.equal(dashboardWithDispute.data.selections.find(s=>s.user_id===memberId).status,'disputed');
 const adminReview=await jsonCall(base,`${bills}/${billId}/selection-review`,{method:'POST',cookie:admin.cookie,body:{selection_id:disputed.data.selection.selection.id,status:'submitted',response:'Reviewed the item and kept the half portion.'}});assert.equal(adminReview.res.status,200);
 const dashboard=await jsonCall(base,`${bills}/${billId}/settlement`,{cookie:admin.cookie});assert.equal(dashboard.data.counts.submitted,3);assert.equal(dashboard.data.counts.awaiting,0);assert.equal(dashboard.data.counts.none,2);assert.equal(dashboard.data.selections.find(s=>s.user_id===deeId).none_reason,'did_not_attend');assert.equal(dashboard.data.selections.find(s=>s.user_id===memberId).explanation,'Reviewed the item and kept the half portion.');assert.equal(dashboard.data.unclaimed.find(i=>i.id===porotta.id).unclaimed_paise,2100);
 assert.equal((await jsonCall(base,`${bills}/${billId}/deadline`,{method:'PATCH',cookie:admin.cookie,body:{version,deadline,locked:true}})).res.status,200);const lockedAttempt=await choose(member,[{bill_item_id:rice.id,allocation_method:'quantity',quantity_milli:250}]);assert.equal(lockedAttempt.res.status,409,'admins can lock selections after submissions');assert.equal((await jsonCall(base,`${bills}/${billId}/deadline`,{method:'PATCH',cookie:admin.cookie,body:{version,deadline,locked:false}})).res.status,200,'admin can reopen selections');
 const policies={[tax.id]:{policy:'proportional'},[fee.id]:{policy:'equal',member_ids:[adminMemberId,memberId,camId,deeId]},[discount.id]:{policy:'proportional'}};
 const finalize=await jsonCall(base,`${bills}/${billId}/finalize`,{method:'POST',cookie:admin.cookie,body:{version,policies,unclaimed_allocations:[{item_id:porotta.id,user_id:memberId,amount_paise:2100,reason:'Admin reviewed the unclaimed side item with the member.'}],reason:'All member selections and remaining items reviewed.'}});assert.equal(finalize.res.status,200,finalize.data.error);assert.equal(finalize.data.total_paise,13100);assert.equal(finalize.data.liabilities.reduce((n,x)=>n+x.total_paise,0),13100);assert.equal(finalize.data.liabilities.find(x=>x.user_id===deeId).charges_paise,50,'none selection remains zero for food while receiving explicitly shared charges');
 const adminLiability=finalize.data.liabilities.find(x=>x.user_id===adminMemberId).total_paise,camLiability=finalize.data.liabilities.find(x=>x.user_id===camId).total_paise,memberLiability=finalize.data.liabilities.find(x=>x.user_id===memberId).total_paise,zeroLiability=finalize.data.liabilities.find(x=>x.user_id===lateMember.data.user.id).total_paise,memberRoom=await jsonCall(base,`/api/groups/${group.id}`,{cookie:member.cookie}),adminRoom=await jsonCall(base,`/api/groups/${group.id}`,{cookie:admin.cookie});assert.equal(zeroLiability,0);
 assert.equal(memberRoom.data.group.bill_collections,undefined,'members cannot access the admin collection summary');assert.ok(adminRoom.data.group.bill_collections,'admin receives the group bill collection summary');assert.notEqual(memberLiability,camLiability,'different item selections produce different payable amounts');
 const collection=adminRoom.data.group.bill_collections.find(x=>x.id===billId),adminCollection=collection.selections.find(x=>x.user_id===adminMemberId),memberCollection=collection.selections.find(x=>x.user_id===memberId),camCollection=collection.selections.find(x=>x.user_id===camId),zeroCollection=collection.selections.find(x=>x.user_id===lateMember.data.user.id);assert.equal(collection.collected_paise,0,'selection submissions are not counted as received money');assert.equal(collection.outstanding_paise,13100-adminLiability,'the payer own share is excluded from amounts to collect');assert.equal(adminCollection.liability.total_paise,adminLiability,'the admin’s submitted selection is included in their finalized share');assert.ok(adminCollection.claims.some(c=>c.label==='Rice'),'the admin’s claimed items are shown in bill collection');assert.equal(adminCollection.payment_status,'self_paid','the bill payer’s finalized share is self-paid');assert.equal(memberCollection.liability.total_paise,memberLiability);assert.equal(memberCollection.item_subtotal_paise,memberCollection.liability.food_paise);assert.ok(memberCollection.claims.some(c=>c.label==='Rice'&&c.quantity_milli===750));assert.equal(memberCollection.payment_status,'not_paid');assert.equal(camCollection.liability.total_paise,camLiability);assert.equal(zeroCollection.payment_status,'not_paid','a submitted selection with zero liability is not shown as having paid');
 const settlement=await jsonCall(base,`${bills}/${billId}/settlement`,{cookie:admin.cookie});assert.equal(settlement.data.totals.outstanding_paise,13100-adminLiability,'settlement outstanding excludes the payer’s self-paid share');
 const memberBill=await jsonCall(base,claimPath,{cookie:member.cookie});assert.equal(memberBill.data.liability.total_paise,memberLiability);assert.equal(memberBill.data.payment.status,'not_paid');assert.deepEqual(memberBill.data.claims.map(c=>c.label).sort(),['Rice','Shared soup'].sort());
 assert.equal((await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:admin.cookie,body:{version,amount_paise:adminLiability,idempotency_key:randomUUID()}})).res.status,409,'the bill payer cannot submit their self-paid share as a member payment');assert.equal((await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:member.cookie,body:{admin_action:'confirm_received',version,user_id:camId}})).res.status,403,'ordinary members cannot mark payment received');assert.equal((await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:admin.cookie,body:{admin_action:'confirm_received',version,user_id:adminMemberId}})).res.status,409,'the bill payer cannot be recorded as having paid themselves');assert.equal((await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:admin.cookie,body:{admin_action:'confirm_received',version,user_id:lateMember.data.user.id}})).res.status,409,'zero-liability members cannot be recorded as having paid');
 const adminNetBefore=adminRoom.data.group.balance,camNetBefore=adminRoom.data.group.balances.find(x=>x.id===camId).netPaise,markedPaid=await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:admin.cookie,body:{admin_action:'confirm_received',version,user_id:camId}});assert.equal(markedPaid.res.status,201,markedPaid.data.error);assert.equal(markedPaid.data.payment.amount_paise,camLiability);const camOwn=await jsonCall(base,`${bills}/${billId}/selection`,{cookie:cam.cookie});assert.equal(camOwn.data.payment.status,'fully_paid','member sees admin-confirmed payment after refreshing');const paidRoom=await jsonCall(base,`/api/groups/${group.id}`,{cookie:admin.cookie}),paidBill=paidRoom.data.group.bill_collections.find(x=>x.id===billId);assert.equal(paidBill.collected_paise,camLiability);assert.equal(paidBill.outstanding_paise,13100-adminLiability-camLiability);assert.equal(paidBill.selections.find(x=>x.user_id===camId).payment_status,'fully_paid');assert.equal(paidBill.selections.find(x=>x.user_id===memberId).payment_status,'not_paid');assert.equal(paidRoom.data.group.balance,adminNetBefore-camLiability,'confirmed collection reduces the admin remaining receivable ledger balance');assert.equal(paidRoom.data.group.balances.find(x=>x.id===camId).netPaise,camNetBefore+camLiability,'confirmed collection offsets the member payable ledger balance');
 const reversed=await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:admin.cookie,body:{admin_action:'reverse_confirmation',payment_id:markedPaid.data.payment.id,reason:'Bank receipt was not actually received.'}});assert.equal(reversed.res.status,200,reversed.data.error);assert.equal((await jsonCall(base,`${bills}/${billId}/selection`,{cookie:cam.cookie})).data.payment.status,'rejected');const reversedRoom=await jsonCall(base,`/api/groups/${group.id}`,{cookie:admin.cookie}),reversedBill=reversedRoom.data.group.bill_collections.find(x=>x.id===billId);assert.ok(reversedBill.selections.find(x=>x.user_id===camId).payment_audit.some(row=>row.action==='confirmation_reversed'),'reversal is retained in payment audit history');assert.equal(reversedBill.collected_paise,0);assert.equal(reversedBill.outstanding_paise,13100-adminLiability);assert.equal(reversedRoom.data.group.balance,adminNetBefore,'reversal restores the receivable ledger balance');assert.equal(reversedRoom.data.group.balances.find(x=>x.id===camId).netPaise,camNetBefore);
 assert.equal((await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:admin.cookie,body:{admin_action:'confirm_received',version,user_id:camId}})).res.status,201,'re-confirming after reversal creates a new confirmed payment record');assert.equal((await jsonCall(base,`${bills}/${billId}/selection`,{cookie:cam.cookie})).data.payment.status,'fully_paid');
 assert.ok(memberLiability>0);
 const reason=await jsonCall(base,`${bills}/${billId}/payment-explanation`,{method:'POST',cookie:member.cookie,body:{version,reason_code:'pay_later',explanation:'I can transfer tomorrow.',idempotency_key:randomUUID()}});assert.equal(reason.res.status,201);
  const half=Math.floor(memberLiability/2),paid1=await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:member.cookie,body:{version,amount_paise:half,reason_code:'pay_later',explanation:'Transfer initiated.',idempotency_key:randomUUID()}});assert.equal(paid1.res.status,201,paid1.data.error);assert.equal((await jsonCall(base,claimPath,{cookie:member.cookie})).data.payment.status,'payment_submitted','a button click does not count as payment received');
 const confirm1=await jsonCall(base,`${bills}/${billId}/payment-review`,{method:'POST',cookie:admin.cookie,body:{payment_id:paid1.data.payment.id,status:'confirmed',response:'Received and verified.'}});assert.equal(confirm1.res.status,200);assert.equal((await jsonCall(base,claimPath,{cookie:member.cookie})).data.payment.status,'partially_paid');
 const second=await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:member.cookie,body:{version,amount_paise:memberLiability-half,idempotency_key:randomUUID()}});assert.equal(second.res.status,201);
 assert.equal((await jsonCall(base,`${bills}/${billId}/payment-review`,{method:'POST',cookie:admin.cookie,body:{payment_id:second.data.payment.id,status:'rejected',response:'Transfer not received.'}})).res.status,200);
 assert.equal((await jsonCall(base,`${bills}/${billId}/payments`,{method:'POST',cookie:member.cookie,body:{payment_id:second.data.payment.id,dispute:true,reason:'My bank confirms the transfer.'}})).res.status,200);
 assert.equal((await jsonCall(base,claimPath,{cookie:member.cookie})).data.payment.status,'disputed');
 assert.equal((await jsonCall(base,`${bills}/${billId}/payment-review`,{method:'POST',cookie:admin.cookie,body:{payment_id:second.data.payment.id,status:'confirmed',response:'Bank reference reviewed; payment received.'}})).res.status,200);
 const allPaid=await jsonCall(base,claimPath,{cookie:member.cookie});assert.equal(allPaid.data.payment.status,'fully_paid');assert.equal(allPaid.data.payment.outstanding_paise,0);assert.equal(allPaid.data.payment_explanation.admin_response,'');
 const adminDashboard=await jsonCall(base,`${bills}/${billId}/settlement`,{cookie:admin.cookie});assert.equal(adminDashboard.data.selections.find(s=>s.user_id===memberId).payment_explanation.explanation,'I can transfer tomorrow.');assert.equal(adminDashboard.data.counts.paid,3,'the payer self-paid share is counted as settled, not outstanding');
 const reopened=await jsonCall(base,`${bills}/${billId}/reopen`,{method:'POST',cookie:admin.cookie,body:{version:version,reason:'Correcting the receipt after member confirmation.'}});assert.equal(reopened.res.status,200);assert.equal(reopened.data.reconfirm_required,true);assert.equal(reopened.data.bill.status,'published');const reopenedSelection=await jsonCall(base,`${bills}/${billId}/selection`,{cookie:member.cookie});assert.equal(reopenedSelection.data.selection.status,'awaiting');assert.ok(reopened.data.bill.version>version,'bill corrections create a new version and require reconfirmation');
 const receipt=await fetch(base+previewPath,{headers:{cookie:member.cookie}});assert.equal(receipt.status,200);assert.equal(receipt.headers.get('content-type'),'image/jpeg');assert.deepEqual(Buffer.from(await receipt.arrayBuffer()),jpeg());
 const pdfUpload=await upload(base,bills,pdf(),{cookie:admin.cookie,name:'scan.pdf',mime:'application/pdf'});assert.equal(pdfUpload.res.status,201);const pdfPreview=await fetch(base+`${bills}/${pdfUpload.data.bill.id}/file`,{headers:{cookie:admin.cookie}});assert.equal(pdfPreview.status,200);assert.equal(pdfPreview.headers.get('content-type'),'application/pdf');assert.deepEqual(Buffer.from(await pdfPreview.arrayBuffer()),pdf());
 assert.equal((await jsonCall(base,`${bills}/${pdfUpload.data.bill.id}`,{method:'DELETE',cookie:admin.cookie})).res.status,200,'unprocessed receipt can be removed/replaced');
 const jpegVariant=jpeg();jpegVariant[23]=2;const jpegUpload=await upload(base,bills,jpegVariant,{cookie:admin.cookie,name:'scan.jpeg',mime:'image/jpeg'});assert.equal(jpegUpload.res.status,201);const jpegPreview=await fetch(base+`${bills}/${jpegUpload.data.bill.id}/file`,{headers:{cookie:admin.cookie}});assert.equal(jpegPreview.status,200);assert.equal(jpegPreview.headers.get('content-type'),'image/jpeg');assert.deepEqual(Buffer.from(await jpegPreview.arrayBuffer()),jpegVariant);assert.equal((await jsonCall(base,`${bills}/${jpegUpload.data.bill.id}`,{method:'DELETE',cookie:admin.cookie})).res.status,200);
 const pngUpload=await upload(base,bills,png(),{cookie:admin.cookie,name:'scan.png',mime:'image/png'});assert.equal(pngUpload.res.status,201);const pngPreview=await fetch(base+`${bills}/${pngUpload.data.bill.id}/file`,{headers:{cookie:admin.cookie}});assert.equal(pngPreview.status,200);assert.equal(pngPreview.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await pngPreview.arrayBuffer()),png());
 const foreign=(await jsonCall(base,'/api/groups',{method:'POST',cookie:admin.cookie,body:{name:'Other'}})).data.group;
 assert.equal((await jsonCall(base,`${path(foreign.id)}/${jpg.data.bill.id}`,{cookie:admin.cookie})).res.status,404,'bill IDs are scoped to group');
 const listing=await jsonCall(base,bills,{cookie:member.cookie});assert.deepEqual(listing.data.bills.map(x=>x.status),['published']);
 const room=await jsonCall(base,`/api/groups/${group.id}`,{cookie:admin.cookie});assert.ok(room.data.group.bills.length>=2);
 const removed=await jsonCall(base,`${bills}/${billId}`,{method:'DELETE',cookie:admin.cookie});assert.equal(removed.res.status,200);assert.equal((await jsonCall(base,`${bills}/${billId}`,{cookie:member.cookie})).res.status,404,'deleted bills disappear from member access');const roomAfterDelete=await jsonCall(base,`/api/groups/${group.id}`,{cookie:member.cookie});assert.equal(roomAfterDelete.data.group.bills.some(b=>b.id===billId),false);assert.equal(roomAfterDelete.data.group.totals.spending,0,'deleting the bill reverses its active spending');assert.equal(roomAfterDelete.data.group.totals.expenses,0,'deleting the bill removes its active expense count');
 const footer=await fetch(base+'/');assert.match(await footer.text(),/anandakr2008@gmail\.com/);
});

test('bill arithmetic rejects invalid paise and reconciles integer charges and discounts',async()=>{
 const {calculateBill}=await import('../lib/bill-service.mjs');
 assert.equal(calculateBill([{item_type:'item',label:'Tea',quantity_milli:1500,unit_price_paise:333,amount_paise:500},{item_type:'tax',label:'Tax',amount_paise:25},{item_type:'discount',label:'Offer',amount_paise:-10}]).total,515);
 assert.throws(()=>calculateBill([{item_type:'item',label:'Tea',quantity_milli:1500,unit_price_paise:333,amount_paise:499}]),/quantity × unit price/);
 assert.throws(()=>calculateBill([{item_type:'discount',label:'Offer',amount_paise:10}]),/Discounts must be negative/);
 assert.ok(randomUUID());
});
