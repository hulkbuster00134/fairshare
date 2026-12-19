import { createHash, randomUUID } from 'node:crypto';

const MAX_FILE = 10 * 1024 * 1024;
const TYPES = { jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', pdf:'application/pdf' };
const invalid = message => { throw Object.assign(new Error(message), { status:400 }); };
export function cents(value) {
  if (!Number.isSafeInteger(value)) invalid('Bill amounts must be whole integer paise.');
  return value;
}
export function inspectReceipt(name, mime, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) invalid('Choose a non-empty receipt file.');
  if (buffer.length > MAX_FILE) throw Object.assign(new Error('Receipt files must be 10 MB or smaller.'), {status:413});
  const ext = String(name||'').split('.').pop().toLowerCase(), expected=TYPES[ext];
  if (!expected || expected!==mime) invalid('Choose a JPG, PNG, or PDF file whose extension and content type match.');
  let jpeg=false,jpegWidth=0,jpegHeight=0;
  if(buffer.length>=14&&buffer[0]===0xff&&buffer[1]===0xd8&&buffer.at(-2)===0xff&&buffer.at(-1)===0xd9){let p=2,sawScan=false;while(p<buffer.length-2){if(buffer[p]!==0xff)break;while(buffer[p]===0xff)p++;const marker=buffer[p++];if(marker===0xd9)break;if(marker===0xda){sawScan=true;break}if(marker===0xd8||marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;if(p+2>buffer.length)break;const length=buffer.readUInt16BE(p);if(length<2||p+length>buffer.length)break;if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)&&length>=7){jpegHeight=buffer.readUInt16BE(p+3);jpegWidth=buffer.readUInt16BE(p+5)}p+=length}jpeg=sawScan&&jpegWidth>0&&jpegHeight>0&&jpegWidth<=4096&&jpegHeight<=4096&&jpegWidth*jpegHeight<=10000000}
  let png=false;
  if(buffer.length>=45&&buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&buffer.readUInt32BE(8)===13&&buffer.toString('ascii',12,16)==='IHDR'){const width=buffer.readUInt32BE(16),height=buffer.readUInt32BE(20),iend=buffer.length-12;png=width>0&&height>0&&width<=4096&&height<=4096&&width*height<=10000000&&buffer.readUInt32BE(iend)===0&&buffer.toString('ascii',iend+4,iend+8)==='IEND'}
  const pdf=buffer.length>=10&&buffer.subarray(0,5).toString('ascii')==='%PDF-'&&buffer.subarray(-2048).includes(Buffer.from('%%EOF'));
  if (!(expected==='image/jpeg'&&jpeg||expected==='image/png'&&png||expected==='application/pdf'&&pdf)) invalid('The file signature is invalid or the receipt is corrupted.');
  return {hash:createHash('sha256').update(buffer).digest('hex'),mime:expected,size:buffer.length};
}
export function calculateBill(items) {
  if(!Array.isArray(items)||items.length>200)invalid('A bill must contain at most 200 rows.');
  let subtotal=0, adjustments=0;
  const rows=items.map((item,index)=>{
    const type=item?.item_type;
    if(!['item','tax','charge','discount'].includes(type))invalid('Bill row type is invalid.');
    const label=typeof item.label==='string'?item.label.trim().replace(/[\u0000-\u001f<>]/g,'').slice(0,160):'';
    if(!label)invalid('Every bill row needs a label.');
    const qty=item.quantity_milli??1000,unit=cents(item.unit_price_paise??0),amount=cents(item.amount_paise);
    if(!Number.isSafeInteger(qty)||qty<=0||qty>10000000)invalid('Item quantity is invalid.');
    const taxIncluded=type==='tax'&&(item.tax_included===true||item.tax_included===1),taxRate=item.tax_rate_bps==null?null:Number(item.tax_rate_bps);
    if(type==='item'){
      const product=Math.round(qty*unit/1000);
      if(product!==amount||amount<0)invalid('Item total must match quantity × unit price in integer paise.');
      subtotal+=amount;
    }else{
      if(type==='discount'&&amount>0||type!=='discount'&&amount<0)invalid('Discounts must be negative and taxes or charges must be non-negative.');
      if(taxIncluded&&amount<0)invalid('Included tax must be non-negative.');
      if(!taxIncluded)adjustments+=amount;
    }
    if(taxRate!==null&&(!Number.isSafeInteger(taxRate)||taxRate<0||taxRate>10000))invalid('Tax rate must be from 0% through 100%.');
    return {id:typeof item.id==='string'&&/^[0-9a-f-]{36}$/i.test(item.id)?item.id:randomUUID(),position:index,item_type:type,label,quantity_milli:qty,unit_price_paise:unit,amount_paise:amount,tax_included:taxIncluded,tax_rate_bps:taxRate,confidence:item.confidence==null?null:Math.max(0,Math.min(1,Number(item.confidence))),uncertainty:typeof item.uncertainty==='string'?item.uncertainty.slice(0,250):''};
  });
  const total=subtotal+adjustments;
  if(!Number.isSafeInteger(subtotal)||!Number.isSafeInteger(total)||total<1)invalid('Bill total must be positive and within the supported range.');
  return {rows,subtotal,total};
}
const parse = raw => { try{return JSON.parse(raw)}catch{return {}} };
export function billSnapshot(db,id,version){
 const bill=db.prepare('SELECT * FROM bills WHERE id=?').get(id); if(!bill)return null;
 const items=db.prepare('SELECT id,position,item_type,label,quantity_milli,unit_price_paise,amount_paise,confidence,uncertainty,tax_included,divisible,tax_rate_bps FROM bill_items WHERE bill_id=? AND version=? ORDER BY position').all(id,version??bill.version);
 const {storage_key,file_hash,...safe}=bill;
 return {...safe,items,ocr_result:parse(bill.ocr_result_json)};
}
export function uploadBill(db,{id,groupId,userId,name,mime,buffer,now}){
 const file=inspectReceipt(name,mime,buffer);
 const duplicate=db.prepare('SELECT id,status FROM bills WHERE group_id=? AND file_hash=?').get(groupId,file.hash);
 if(duplicate)throw Object.assign(new Error(`This receipt was already uploaded as bill ${duplicate.id}.`),{status:409,billId:duplicate.id});
 const billId=id(),storageKey=`${billId}.${file.mime==='image/jpeg'?'jpg':file.mime==='image/png'?'png':'pdf'}`;
 db.prepare(`INSERT INTO bills(id,group_id,uploaded_by,file_hash,storage_key,original_name,mime_type,file_size,status,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?, 'uploaded',?,?)`).run(billId,groupId,userId,file.hash,storageKey,String(name).replace(/[\\/\u0000-\u001f]/g,'_').slice(-180),file.mime,file.size,now,now);
 return billSnapshot(db,billId);
}
export function saveBill(db,{billId,items,restaurant,address,receiptNumber,billDate,billTime,persons,paymentMethod,paymentReference,statedTotal,reason,userId,action,now}){
 const bill=db.prepare('SELECT * FROM bills WHERE id=?').get(billId);if(!bill)throw Object.assign(new Error('Bill not found.'),{status:404});
 if(!['uploaded','draft','failed','published'].includes(bill.status))throw Object.assign(new Error('Finalized bills cannot be changed.'),{status:409});
 const financial=calculateBill(items),stated=cents(statedTotal);
 if(stated<1)invalid('Enter the receipt-stated total in rupees and paise.');
 if(financial.total!==stated&&!String(reason||'').trim())invalid('The calculated and receipt-stated totals differ. Record a reason to save this discrepancy.');
 const version=bill.version+1;
 db.prepare(`UPDATE bills SET status='draft',restaurant_name=?,restaurant_address=?,receipt_number=?,bill_date=?,bill_time=?,persons=?,payment_method=?,payment_reference=?,subtotal_paise=?,stated_total_paise=?,reason=?,version=?,updated_at=? WHERE id=?`)
   .run(String(restaurant||'').trim().slice(0,160),String(address||'').trim().slice(0,300),String(receiptNumber||'').trim().slice(0,100),/^\d{4}-\d{2}-\d{2}$/.test(billDate||'')?billDate:null,/^\d{2}:\d{2}$/.test(billTime||'')?billTime:'',Number.isSafeInteger(persons)&&persons>=1&&persons<=1000?persons:null,String(paymentMethod||'').trim().slice(0,60),String(paymentReference||'').trim().slice(0,100),financial.subtotal,stated,String(reason||'').trim().slice(0,500),version,now,billId);
 const insert=db.prepare(`INSERT INTO bill_items(id,bill_id,version,position,item_type,label,quantity_milli,unit_price_paise,amount_paise,confidence,uncertainty,tax_included,tax_rate_bps) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
 for(const row of financial.rows)insert.run(randomUUID(),billId,version,row.position,row.item_type,row.label,row.quantity_milli,row.unit_price_paise,row.amount_paise,row.confidence,row.uncertainty,row.tax_included?1:0,row.tax_rate_bps);
 const snapshot=billSnapshot(db,billId,version);
 db.prepare('INSERT INTO bill_audit(id,bill_id,actor_id,action,from_version,to_version,snapshot_json,created_at) VALUES(?,?,?,?,?,?,?,?)')
   .run(randomUUID(),billId,userId,action||'draft_saved',bill.version,version,JSON.stringify(snapshot),now);
 return snapshot;
}
export function publishBill(db,billId,userId,now){
 const bill=db.prepare('SELECT * FROM bills WHERE id=?').get(billId);if(!bill)throw Object.assign(new Error('Bill not found.'),{status:404});
 if(bill.status!=='draft')throw Object.assign(new Error('Save a draft before publishing.'),{status:409});
 if(!bill.restaurant_name||bill.stated_total_paise<1)invalid('Restaurant and receipt-stated total are required before publishing.');
 const calc=calculateBill(db.prepare('SELECT * FROM bill_items WHERE bill_id=? AND version=? ORDER BY position').all(billId,bill.version));
 if(!calc.rows.some(row=>row.item_type==='item'))invalid('Add at least one food item before publishing this bill.');
 if(calc.rows.some(row=>row.uncertainty))invalid('Review or correct every highlighted receipt field before publishing.');
 if(calc.total!==bill.stated_total_paise)invalid(`Totals do not match. Calculated ${calc.total} paise; receipt states ${bill.stated_total_paise} paise. Correct the bill before publishing.`);
 const version=bill.version+1;db.prepare("UPDATE bills SET status='published',version=?,updated_at=? WHERE id=?").run(version,now,billId);
 const prev=db.prepare('SELECT * FROM bill_items WHERE bill_id=? AND version=?').all(billId,bill.version),insert=db.prepare(`INSERT INTO bill_items(id,bill_id,version,position,item_type,label,quantity_milli,unit_price_paise,amount_paise,confidence,uncertainty,tax_included,divisible,tax_rate_bps) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
 for(const row of prev)insert.run(randomUUID(),billId,version,row.position,row.item_type,row.label,row.quantity_milli,row.unit_price_paise,row.amount_paise,row.confidence,row.uncertainty,row.tax_included||0,row.divisible??1,row.tax_rate_bps??null);
 const snapshot=billSnapshot(db,billId,version);db.prepare('INSERT INTO bill_audit(id,bill_id,actor_id,action,from_version,to_version,snapshot_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),billId,userId,'published',bill.version,version,JSON.stringify(snapshot),now);return snapshot;
}
export function saveOcrResult(db,billId,userId,result,now){
 const bill=db.prepare('SELECT * FROM bills WHERE id=?').get(billId);if(!bill)throw Object.assign(new Error('Bill not found.'),{status:404});
 const version=bill.version+1,fields=result.fields||{},rows=Array.isArray(result.items)?result.items:[];
 db.prepare(`UPDATE bills SET status='draft',restaurant_name=?,restaurant_address=?,receipt_number=?,bill_date=?,bill_time=?,persons=?,payment_method=?,payment_reference=?,subtotal_paise=?,stated_total_paise=?,version=?,ocr_status=?,ocr_status_label=?,ocr_engine=?,ocr_error=?,ocr_result_json=?,updated_at=? WHERE id=?`)
 .run(String(fields.restaurant_name||'').slice(0,160),String(fields.restaurant_address||'').slice(0,300),String(fields.receipt_number||'').slice(0,100),/^\d{4}-\d{2}-\d{2}$/.test(fields.bill_date||'')?fields.bill_date:null,/^\d{2}:\d{2}$/.test(fields.bill_time||'')?fields.bill_time:'',Number.isSafeInteger(fields.persons)&&fields.persons>=1&&fields.persons<=1000?fields.persons:null,String(fields.payment_method||'').slice(0,60),String(fields.payment_reference||'').slice(0,100),Number.isSafeInteger(fields.subtotal_paise)?fields.subtotal_paise:0,Number.isSafeInteger(fields.stated_total_paise)?fields.stated_total_paise:0,version,result.status==='empty'?'empty':'complete',result.status==='complete_with_warnings'?'extraction_completed_with_warnings':result.status==='empty'?'extraction_empty':'extraction_completed',result.engine||'tesseract','',JSON.stringify({warnings:result.warnings||[],confidence:result.confidence||0,text:result.text||'',fields,items:rows,words:(result.words||[]).slice(0,10000).map(({page,block,paragraph,line,left,top,width,height,confidence,text})=>({page,block,paragraph,line,left,top,width,height,confidence,text}))}),now,billId);
 const put=db.prepare(`INSERT INTO bill_items(id,bill_id,version,position,item_type,label,quantity_milli,unit_price_paise,amount_paise,confidence,uncertainty,tax_included,tax_rate_bps) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
 let subtotal=0;
 for(const [position,row] of rows.entries()){
  if(!['item','tax','charge','discount'].includes(row.item_type)||!String(row.label||'').trim()||!Number.isSafeInteger(row.amount_paise)||!Number.isSafeInteger(row.quantity_milli)||!Number.isSafeInteger(row.unit_price_paise))continue;
  put.run(randomUUID(),billId,version,position,row.item_type,String(row.label).slice(0,160),row.quantity_milli,row.unit_price_paise,row.amount_paise,Number.isFinite(row.confidence)?Math.max(0,Math.min(1,row.confidence)):null,String(row.uncertainty||'').slice(0,250),row.tax_included?1:0,row.tax_rate_bps??null);if(row.item_type==='item')subtotal+=row.amount_paise;
 }
 const snapshot=billSnapshot(db,billId,version);
 db.prepare('INSERT INTO bill_audit(id,bill_id,actor_id,action,from_version,to_version,snapshot_json,created_at) VALUES(?,?,?,\'updated\',?,?,?,?)').run(randomUUID(),billId,userId,bill.version,version,JSON.stringify(snapshot),now);
 db.prepare("UPDATE bill_ocr_jobs SET status=?,engine=?,error=?,finished_at=? WHERE bill_id=? AND status='processing'").run(result.status==='empty'?'empty':'completed',result.engine||'tesseract',(result.warnings||[]).join(' '),now,billId);
 return snapshot;
}
