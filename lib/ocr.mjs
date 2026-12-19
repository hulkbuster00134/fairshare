import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, copyFile } from 'node:fs/promises';
import { accessSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

const exists=path=>{try{accessSync(path);return true}catch{return false}};
const WIN_TESS='C:\\Program Files\\Tesseract-OCR\\tesseract.exe';
const WIN_PDF='C:\\Program Files\\Tesseract-OCR\\pdftoppm.exe';
const PATH_PDF=process.platform==='win32'?process.env.PATH?.split(';').map(p=>join(p,'pdftoppm.exe')).find(exists):null;
export function resolveOcrBinaries(env=process.env,platform=process.platform){return {tesseract:env.TESSERACT_CMD||(platform==='win32'&&exists(WIN_TESS)?WIN_TESS:'tesseract'),pdftoppm:env.PDFTOPPM_CMD||(platform==='win32'?(exists(WIN_PDF)?WIN_PDF:PATH_PDF||'pdftoppm'):'pdftoppm')}}
export const OCR_BINARIES=resolveOcrBinaries();
function run(file,args,{timeout=90000,maxBuffer=12*1024*1024}={}){return new Promise((resolve,reject)=>{const child=spawn(file,args,{windowsHide:true,env:process.env});let out=[],err=[],size=0,done=false;const finish=(fn,v)=>{if(done)return;done=true;clearTimeout(timer);fn(v)};const timer=setTimeout(()=>{child.kill('SIGKILL');finish(reject,Object.assign(new Error(`${file} timed out`),{code:'ETIMEDOUT',command:file}))},timeout);child.stdout.on('data',b=>{size+=b.length;if(size>maxBuffer){child.kill('SIGKILL');finish(reject,Object.assign(new Error('OCR output exceeded its size limit.'),{code:'EOUTPUT',command:file}));return}out.push(b)});child.stderr.on('data',b=>{if(Buffer.concat(err).length<20000)err.push(b)});child.on('error',e=>{e.command=file;finish(reject,e)});child.on('close',code=>code===0?finish(resolve,Buffer.concat(out).toString('utf8')):finish(reject,Object.assign(new Error(Buffer.concat(err).toString('utf8').trim()||`${file} exited with ${code}`),{code:code===null?'ECANCELLED':`E${code}`,command:file})))})}
const clean=s=>String(s||'').replace(/[\u0000-\u001f<>]/g,' ').replace(/\s+/g,' ').trim().slice(0,160);
const normalizedConfidence=value=>{const n=Number(value);return Number.isFinite(n)?Math.max(0,Math.min(1,n>1?n/100:n)):0};
const money=s=>{const m=String(s).replace(/,/g,'').match(/^(\d{1,9})(?:\.(\d{1,2}))?$/);return m?Number(m[1])*100+Number((m[2]||'').padEnd(2,'0')):null};
const monthNumber=name=>({jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12})[name.slice(0,3).toLowerCase()];
function dates(s){
 let m=s.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);if(m)return `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`;
 m=s.match(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})\b/);if(m&&+m[1]<=31&&+m[2]<=12)return `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
 m=s.match(/\b(\d{1,2})[-\s/]([A-Za-z]{3,9})[-\s/](20\d{2})\b/);const month=m&&monthNumber(m[2]);return month?`${m[3]}-${String(month).padStart(2,'0')}-${m[1].padStart(2,'0')}`:null;
}
function amounts(line){return [...line.matchAll(/(?<![\w/.-])(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)(?![\w/.-])/gi)].map(m=>({value:money(m[1]),start:m.index})).filter(x=>x.value!==null)}
function lineRecords(text,words,lineGroups){
 let groups=lineGroups;
 if(!groups?.length&&words.length){const byLine=new Map();for(const word of words){const key=[word.page,word.block,word.paragraph,word.line].join(':');byLine.set(key,[...(byLine.get(key)||[]),word])}groups=[...byLine.values()]}
 if(groups?.length){
  const rows=groups.map(row=>{const sorted=[...row].sort((a,b)=>a.left-b.left),source=sorted.map(w=>w.text).join(' '),avg=sorted.reduce((n,w)=>n+w.confidence,0)/sorted.length;return {text:source.trim(),words:sorted,confidence:avg,top:Math.min(...sorted.map(w=>w.top)),page:sorted[0].page||1}}).filter(row=>row.text).sort((a,b)=>a.page-b.page||a.top-b.top),merged=[];
  for(const row of rows){const previous=merged.at(-1),height=Math.max(0,...row.words.map(w=>w.height),...(previous?.words||[]).map(w=>w.height)),tolerance=Math.min(18,Math.max(10,Math.round(height*.45)));
   if(previous&&previous.page===row.page&&row.top-previous.top<=tolerance){previous.words=[...previous.words,...row.words].sort((a,b)=>a.left-b.left);previous.text=previous.words.map(w=>w.text).join(' ');previous.confidence=previous.words.reduce((n,w)=>n+w.confidence,0)/previous.words.length;previous.top=Math.min(previous.top,row.top)}
   else merged.push(row)
  }
  return merged
 }
 return String(text||'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean).map(text=>({text,words:[],confidence:normalizedConfidence(1),top:null,page:1}));
}
function bestNameConfidence(row,label,fallback){
 if(!row.words.length)return fallback;
 const tokens=new Set(label.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
 const matching=row.words.filter(word=>tokens.has(word.text.toLowerCase().replace(/[^a-z0-9]/g,'')));
 return matching.length?matching.reduce((n,word)=>n+word.confidence,0)/matching.length:row.confidence;
}
function editDistance(a,b){
 const row=Array.from({length:b.length+1},(_,index)=>index);
 for(let i=1;i<=a.length;i++){let diagonal=row[0];row[0]=i;for(let j=1;j<=b.length;j++){const above=row[j];row[j]=Math.min(row[j]+1,row[j-1]+1,diagonal+(a[i-1]===b[j-1]?0:1));diagonal=above}}
 return row[b.length];
}
function itemRow(line){
 const canonical=line.match(/^\s*(.+?)\s+(\d+(?:\.\d{1,3})?)\s*[x×]\s*(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)\s*(?:[=:-]\s*)?(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)\s*$/i);
 const row=canonical||line.match(/^\s*(.*?)\s+(\d+(?:\.\d{1,3})?)\s+(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)\s+(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?)\s*$/i);
 if(!row)return null;
 const label=clean(row[1].replace(/^\s*\d{1,3}[.)]?\s+/,''));
 const quantity=Number(row[2]),unit=money(row[3]),total=money(row[4]);
 if(!label||!/[a-z]/i.test(label)||!Number.isFinite(quantity)||quantity<=0||quantity>10000||unit===null||total===null)return null;
 return {label,quantity,unit,total};
}
function partialItemRow(line){
 const normalized=line.replace(/^\s*\d{1,3}[.)]?\s+/,'');
 const match=normalized.match(/^(.*?)\s+(\d+(?:\.\d{1,3})?)(?:\s+(?:₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?))?\s*$/i);
 if(!match)return null;
 const label=clean(match[1]),quantity=Number(match[2]),unit=match[3]?money(match[3]):0;
 if(!label||!/[a-z]/i.test(label)||!Number.isFinite(quantity)||quantity<=0||quantity>10000||unit===null)return null;
 return {label,quantity,unit,total:Math.round(quantity*unit)};
}
function receiptTime(text){
 const match=text.match(/\b(1[0-2]|0?[1-9]):([0-5]\d)\s*([ap])\.?m\.?\b/i);if(!match)return null;
 let hour=Number(match[1])%12;if(match[3].toLowerCase()==='p')hour+=12;
 return `${String(hour).padStart(2,'0')}:${match[2]}`;
}
async function refineItemNames(items,pages,{dir,tesseract,tessdata,language}){
 let itemIndex=0;
 for(const {data,image} of pages){
  const rows=lineRecords('',data.words,data.lines);
  for(const row of rows){
   const parsed=itemRow(row.text);if(!parsed)continue;
   while(itemIndex<items.length&&items[itemIndex].item_type!=='item')itemIndex++;
   const item=items[itemIndex++];if(!item||!row.words.length)continue;
   if(item.confidence!==null&&item.confidence>=.93)continue;
   const labelTokens=new Set(parsed.label.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
   const labelWords=row.words.filter(word=>labelTokens.has(word.text.toLowerCase().replace(/[^a-z0-9]/g,'')));
   if(!labelWords.length)continue;
   const labelRight=Math.max(...labelWords.map(word=>word.left+word.width));
   const quantityWord=row.words.filter(word=>word.left>=labelRight&&/^\d+(?:[.,]\d+)*$/.test(word.text)).sort((a,b)=>a.left-b.left)[0];
   if(!quantityWord)continue;
   const metadata=await sharp(image).metadata(),left=Math.max(0,Math.min(...labelWords.map(word=>word.left))-5),top=Math.max(0,row.top-4),right=Math.min(metadata.width||0,quantityWord.left-8),bottom=Math.min(metadata.height||0,Math.max(...row.words.map(word=>word.top+word.height))+4);
   if(right-left<20||bottom-top<8)continue;
   const cropPath=join(dir,`name-${itemIndex}.png`),width=right-left;
   await sharp(image).extract({left,top,width,height:bottom-top}).resize({width:Math.min(1400,Math.max(width*3,300))}).grayscale().normalize().sharpen().png().toFile(cropPath);
   const args=[cropPath,'stdout','-l',language,'--psm','13'];if(tessdata)args.push('--tessdata-dir',tessdata);args.push('tsv');
   const recognized=parseTsv(await run(tesseract,args)),candidateTokens=recognized.words.map(word=>word.text).filter(token=>/^[A-Za-z][A-Za-z'-]*$/.test(token)),candidate=clean(candidateTokens.join(' ')),originalTokens=parsed.label.split(/\s+/).filter(token=>/[a-z]{2}/i.test(token)),originalCompact=originalTokens.join('').toLowerCase(),candidateCompact=candidateTokens.join('').toLowerCase();
   const aligned=candidateTokens.length===originalTokens.length&&candidateTokens.every((token,index)=>editDistance(token.toLowerCase(),originalTokens[index].toLowerCase())<=Math.max(1,Math.floor(originalTokens[index].length*.2)));
   if(aligned&&editDistance(originalCompact,candidateCompact)<=Math.max(1,Math.floor(originalCompact.length*.2))){
    if(candidateCompact!==originalCompact){item.label=candidate;item.confidence=Math.min(item.confidence??1,recognized.confidence);if(item.confidence<.72)item.uncertainty='Low OCR confidence; verify item text.'}
   }
  }
 }
}
export function parseReceiptText(text,confidence=1,words=[],lineGroups=[]){
 const baseConfidence=normalizedConfidence(confidence),records=lineRecords(text,words,lineGroups),lines=records.map(row=>row.text),warnings=[];
 const fields={restaurant_name:'',restaurant_address:'',receipt_number:'',bill_date:null,bill_time:null,persons:null,payment_method:'',payment_reference:'',subtotal_paise:0,stated_total_paise:0};
 const headerExcluded=/^(?:tax\s*invoice|receipt|bill|invoice|date|cashier|table|token|gstin|phone|mobile|address|persons|time|type)\b/i;
 const nameCandidates=records.filter(row=>/[a-z]{3}/i.test(row.text)&&!headerExcluded.test(row.text)&&!/^\W+$/.test(row.text)&&row.confidence>=.5&&(!Number.isFinite(row.top)||row.top<500));
 const nameRow=nameCandidates.sort((a,b)=>{
  const score=row=>{const tokens=row.text.match(/[A-Za-z]{2,}/g)||[],letters=(row.text.match(/[A-Za-z]/g)||[]).length,noise=Math.max(0,row.text.length-letters)/Math.max(row.text.length,1);return row.confidence+(tokens.length<=4?.2:0)-noise}
  return score(b)-score(a)||(a.top??0)-(b.top??0)
 })[0];
 fields.restaurant_name=clean(nameRow?.words.length?nameRow.words.filter(word=>word.text.length>1||word.confidence>=.65).map(word=>word.text).join(' '):nameRow?.text||'');
 const addressStart=records.findIndex(row=>/\b(?:no\.?\s*\d+|\d{1,5}\s+[\w.-]+\s+(?:road|street|st\.|lane|avenue|ave\.))\b/i.test(row.text));
 if(addressStart>=0){
  const address=[];
  for(const row of records.slice(addressStart,addressStart+3)){if(/\b(?:phone|mobile|gstin|bill\s*no|invoice)\b/i.test(row.text))break;address.push(row.text)}
  fields.restaurant_address=clean(address.map(line=>line.replace(/[,;:\s]+$/,'')).join(', '));
 }
 for(const line of lines){
  const n=line.match(/(?:receipt|invoice|bill)\s*(?:no\.?|number|#)\s*[:#-]?\s*([A-Z0-9/-]{2,30})/i);if(n&&!fields.receipt_number)fields.receipt_number=n[1];
  if(!fields.bill_date)fields.bill_date=dates(line);
  if(fields.persons===null){const people=line.match(/\bpersons?\s*[:#-]?\s*(\d{1,3})\b/i);if(people)fields.persons=Number(people[1])}
  if(!fields.bill_time)fields.bill_time=receiptTime(line);
  if(!fields.payment_method){const payment=line.match(/\bpayment\s*(?:mode|method)\s*[:#-]?\s*([a-z][a-z0-9 -]{1,30})/i);if(payment)fields.payment_method=clean(payment[1].split(/\b(?:ref|reference)\b/i)[0])}
  if(!fields.payment_reference){const reference=line.match(/(?:upi\s*)?ref(?:erence)?\s*(?:no\.?|number|#)?\s*[:#-]?\s*([A-Z0-9/-]{4,40})/i);if(reference)fields.payment_reference=reference[1]}
 }
 const excluded=/\b(receipt|invoice|bill|table|token|order|cashier|server|gstin|phone|mobile|address|date|time|customer|fssai|persons?)\b/i,items=[];
 const itemHeader=records.findIndex(row=>/\b(?:item|description)\b/i.test(row.text)&&/\b(?:qty|quantity)\b/i.test(row.text)&&/\b(?:rate|price|amount)\b/i.test(row.text)),subtotalLine=records.findIndex(row=>/\bsub.?total\b/i.test(row.text)),parsedItemLines=new Set();
 for(const row of records){const line=row.text;if(excluded.test(line))continue;const vals=amounts(line);if(!vals.length)continue;
  if(/\b(sub.?total|grand\s*total|net\s*payable|amount\s*payable|total\s*payable|amount\s*due)\b/i.test(line)){const v=vals.at(-1).value;if(/sub.?total/i.test(line))fields.subtotal_paise=v;if(/grand\s*total|net\s*payable|amount\s*payable|total\s*payable|amount\s*due/i.test(line))fields.stated_total_paise=v;continue}
  const tax=line.match(/\b(cgst|sgst|igst|gst|tax)\b/i),discount=/\b(discount|coupon|offer)\b/i.test(line),charge=/service\s*charge|packaging|delivery|convenience\s*fee/i.test(line);
  if(tax||discount||charge){const amount=vals.at(-1).value,rate=line.match(/(?:@|\b)(\d{1,2}(?:\.\d{1,2})?)\s*%/),label=tax?tax[1].toUpperCase():clean(line.replace(/(?:₹|rs\.?\s*)?[\d,]+(?:\.\d{1,2})?/gi,'').replace(/\d+(?:\.\d+)?\s*%/g,'').replace(/[@:=~]/g,' '));items.push({item_type:discount?'discount':tax?'tax':'charge',label:clean(label)||(tax?'Tax':'Charge'),quantity_milli:1000,unit_price_paise:Math.abs(amount),amount_paise:discount?-Math.abs(amount):Math.abs(amount),tax_rate_bps:rate?Math.round(+rate[1]*100):null,tax_included:!!tax&&/\bincl(?:uded)?\b/i.test(line),confidence:row.confidence,uncertainty:row.confidence<.72?'Low OCR confidence; verify this adjustment.':''});continue}
  if(/\b(total|cash|change|balance|paid|subtotal)\b/i.test(line))continue;
  const parsed=itemRow(line);if(!parsed||excluded.test(parsed.label))continue;parsedItemLines.add(line);
  const product=Math.round(parsed.quantity*parsed.unit),itemConfidence=bestNameConfidence(row,parsed.label,baseConfidence);
  items.push({item_type:'item',label:parsed.label,quantity_milli:Math.round(parsed.quantity*1000),unit_price_paise:parsed.unit,amount_paise:parsed.total,confidence:itemConfidence,uncertainty:itemConfidence<.72?'Low OCR confidence; verify item text.':product!==parsed.total?'Quantity × unit price differs from line amount.':''});
 }
 if(itemHeader>=0){
  const end=subtotalLine>itemHeader?subtotalLine:records.length;
  for(const row of records.slice(itemHeader+1,end)){
   const line=row.text;if(parsedItemLines.has(line)||excluded.test(line)||/\b(?:qty|quantity|rate|price|amount|item\s*name)\b/i.test(line)||!/[a-z]{2}/i.test(line))continue;
   const parsed=itemRow(line)||partialItemRow(line),label=parsed?.label||clean(line.replace(/^\s*\d{1,3}[.)]?\s*/,''));if(!label)continue;
   const itemConfidence=bestNameConfidence(row,label,baseConfidence);
   items.push({item_type:'item',label,quantity_milli:Math.round((parsed?.quantity||1)*1000),unit_price_paise:parsed?.unit||0,amount_paise:parsed?.total||0,confidence:itemConfidence,uncertainty:'Incomplete item row; verify its quantity and prices.'});
  }
 }
 if(!fields.bill_date)fields.bill_date=dates(lines.join(' '));
 const subtotal=items.filter(x=>x.item_type==='item').reduce((n,x)=>n+x.amount_paise,0);
 if(fields.subtotal_paise&&fields.subtotal_paise!==subtotal)warnings.push(`Item amounts total ${subtotal} paise but receipt subtotal is ${fields.subtotal_paise} paise.`);
 if(!fields.restaurant_name)warnings.push('Restaurant name needs review.');
 if(!fields.bill_date)warnings.push('Receipt date needs review.');
 if(!items.some(x=>x.item_type==='item'))warnings.push('No food item rows were confidently recognized.');
 if(!fields.stated_total_paise)warnings.push('Final payable amount needs review.');
 return {fields,items,warnings,text:String(text||'').slice(0,100000),confidence:baseConfidence,words};
}
export function parseTsv(tsv){const words=[],lines=new Map(),blocks=new Map();for(const row of tsv.split(/\r?\n/).slice(1)){const c=row.split('\t');if(c.length<12)continue;const text=c.slice(11).join('\t').trim(),conf=Number(c[10]);if(!text||!Number.isFinite(conf)||conf<0)continue;const w={page:+c[1]||1,block:+c[2]||0,paragraph:+c[3]||0,line:+c[4]||0,left:+c[6]||0,top:+c[7]||0,width:+c[8]||0,height:+c[9]||0,confidence:conf/100,text};words.push(w);const lk=[w.page,w.block,w.paragraph,w.line].join(':'),bk=[w.page,w.block,w.paragraph].join(':');lines.set(lk,[...(lines.get(lk)||[]),w]);blocks.set(bk,[...(blocks.get(bk)||[]),w])}const sort=(a,b)=>a.left-b.left;return {words,lines:[...lines.values()].map(x=>x.sort(sort)),blocks:[...blocks.values()].map(x=>x.sort((a,b)=>a.top-b.top||a.left-b.left)),confidence:words.length?words.reduce((n,w)=>n+w.confidence,0)/words.length:0}}

export async function processGeminiFallback({sourcePath,mime,apiKey=process.env.GEMINI_API_KEY,model=process.env.GEMINI_MODEL||'gemini-2.5-flash',timeout=30000}){
 if(!apiKey)throw Object.assign(new Error('Gemini fallback is unavailable because GEMINI_API_KEY is not configured.'),{status:'unavailable',code:'GEMINI_NO_KEY'});
 let {readFile}=await import('node:fs/promises');
 let bytes=await readFile(sourcePath);
 if(mime!=='application/pdf'&&bytes.length>8*1024*1024)bytes=await sharp(bytes,{limitInputPixels:10000000}).resize({width:1600,withoutEnlargement:true}).jpeg({quality:82}).toBuffer();
 const payload={contents:[{parts:[{text:`Extract this receipt faithfully as JSON only. Never invent missing values. Use paise integers (rupees*100). Include restaurant_name,address,phone,gstin,receipt_number,bill_date (YYYY-MM-DD),bill_time (HH:mm),persons,dine_in_or_takeaway,table_number,payment_method,payment_reference,subtotal_paise,stated_total_paise,items:[{item_type:item|tax|charge|discount,label,quantity_milli,unit_price_paise,amount_paise,tax_rate_bps,tax_included}],warnings. Mark uncertain fields in warnings; do not mistake metadata or serial numbers for items.`},{inline_data:{mime_type:mime,data:bytes.toString('base64')}}]}],generationConfig:{responseMimeType:'application/json',temperature:0.1}};
 const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeout);
 let response;
 try{
  response=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),signal:controller.signal});
 }catch(error){throw Object.assign(new Error(error.name==='AbortError'?'Gemini fallback timed out.':`Gemini fallback could not be reached: ${error.message}`),{status:'failed',code:'GEMINI_NETWORK'})}
 finally{clearTimeout(timer)}
 if(!response.ok){
  const detail=await response.text().catch(()=>'');
  const code=response.status===429?'GEMINI_RATE_LIMIT':response.status===404?'GEMINI_MODEL_UNAVAILABLE':`GEMINI_HTTP_${response.status}`;
  throw Object.assign(new Error(`Gemini fallback failed (${response.status})${detail?'':'.'}`),{status:'failed',code,detail:detail.slice(0,1000)});
 }
 const result=await response.json();
 const text=result.candidates?.[0]?.content?.parts?.map(part=>part.text||'').join('').trim();
 if(!text)throw Object.assign(new Error('Gemini returned no extractable receipt text.'),{status:'failed',code:'GEMINI_EMPTY'});
 let parsed;
 try{const cleaned=text.replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'');parsed=JSON.parse(cleaned)}catch(error){throw Object.assign(new Error('Gemini returned JSON that could not be parsed.'),{status:'failed',code:'GEMINI_BAD_JSON',cause:error})}
 const fields={restaurant_name:clean(parsed.restaurant_name||''),restaurant_address:clean(parsed.address||parsed.restaurant_address||''),restaurant_phone:clean(parsed.phone||parsed.restaurant_phone||''),gstin:clean(parsed.gstin||''),receipt_number:clean(parsed.receipt_number||''),bill_date:parsed.bill_date||null,bill_time:parsed.bill_time||null,table_number:parsed.table_number||null,persons:Number.isFinite(Number(parsed.persons))?Number(parsed.persons):null,dine_in_or_takeaway:clean(parsed.dine_in_or_takeaway||''),payment_method:clean(parsed.payment_method||''),payment_reference:clean(parsed.payment_reference||''),subtotal_paise:Number.isInteger(parsed.subtotal_paise)?parsed.subtotal_paise:0,stated_total_paise:Number.isInteger(parsed.stated_total_paise)?parsed.stated_total_paise:0};
 const items=(Array.isArray(parsed.items)?parsed.items:[]).map((item,index)=>{
  const type=['item','tax','charge','discount'].includes(item.item_type)?item.item_type:'item';
  const uncertain=String(item.uncertainty||item.warning||'').trim();
  return {item_type:type,label:clean(item.label||`Uncertain item ${index+1}`),quantity_milli:Number.isInteger(item.quantity_milli)?item.quantity_milli:Math.round((Number(item.quantity)||1)*1000),unit_price_paise:Number.isInteger(item.unit_price_paise)?item.unit_price_paise:0,amount_paise:Number.isInteger(item.amount_paise)?item.amount_paise:0,tax_rate_bps:Number.isInteger(item.tax_rate_bps)?item.tax_rate_bps:null,tax_included:item.tax_included===true,confidence:.88,uncertainty:uncertain||'Verify Gemini-extracted value.'};
 });
 const warnings=Array.isArray(parsed.warnings)?parsed.warnings.map(clean).filter(Boolean):[];
 return {fields,items,warnings,text,text,status:'complete_with_warnings',engine:'gemini',confidence:.88,words:[]};
}
export async function processReceipt({sourcePath,mime,tesseract=OCR_BINARIES.tesseract,pdfToPpm=OCR_BINARIES.pdftoppm,tessdata=process.env.TESSDATA_PREFIX||(process.platform==='win32'&&exists('C:\\Program Files\\Tesseract-OCR\\tessdata')?'C:\\Program Files\\Tesseract-OCR\\tessdata':''),language=process.env.TESSERACT_LANG||'eng',geminiFallback=false,geminiConsent=false,geminiModel=process.env.GEMINI_MODEL||'gemini-2.5-flash'}){
 const dir=await mkdtemp(join(tmpdir(),'fairshare-ocr-'));try{const local=join(dir,mime==='application/pdf'?'receipt.pdf':`receipt.${mime==='image/png'?'png':'jpg'}`);await copyFile(sourcePath,local);let files=[];if(mime==='application/pdf'){const prefix=join(dir,'page');await run(pdfToPpm,['-r','250','-f','1','-l','10','-png',local,prefix],{timeout:60000});files=(await readdir(dir)).filter(n=>/^page-\d+\.png$/.test(n)).sort().map(n=>join(dir,n));if(!files.length)throw Object.assign(new Error('PDF rasterization produced no pages.'),{code:'EEMPTY',command:pdfToPpm})}else files=[local];
 const pages=[];
 for(const image of files){
  const metadata=await sharp(image,{limitInputPixels:10000000}).metadata();let prepared=metadata.orientation&&metadata.orientation!==1?join(dir,`oriented-${pages.length}.png`):image;
  if(prepared!==image)await sharp(image,{limitInputPixels:10000000}).rotate().png().toFile(prepared);
  const recognize=async(input,psm)=>{const args=[input,'stdout','-l',language,'--psm',String(psm)];if(tessdata)args.push('--tessdata-dir',tessdata);args.push('tsv');return parseTsv(await run(tesseract,args))};
  let page=await recognize(prepared,6),pageText=page.lines.map(row=>row.map(w=>w.text).join(' ')).join('\n'),pageParsed=parseReceiptText(pageText,page.confidence,page.words,page.lines);
  if(pageParsed.items.filter(item=>item.item_type==='item').length<3){
   const enhanced=join(dir,`enhanced-${pages.length}.png`);await sharp(image,{limitInputPixels:10000000}).rotate().grayscale().normalize().sharpen().png().toFile(enhanced);
   const alternate=await recognize(enhanced,6),alternateText=alternate.lines.map(row=>row.map(w=>w.text).join(' ')).join('\n'),alternateParsed=parseReceiptText(alternateText,alternate.confidence,alternate.words,alternate.lines);
   if(alternateParsed.items.filter(item=>item.item_type==='item').length>pageParsed.items.filter(item=>item.item_type==='item').length){page=alternate;prepared=enhanced}
   else if(pageParsed.items.filter(item=>item.item_type==='item').length===0){const oriented=await recognize(prepared,1),orientedText=oriented.lines.map(row=>row.map(w=>w.text).join(' ')).join('\n'),orientedParsed=parseReceiptText(orientedText,oriented.confidence,oriented.words,oriented.lines);if(orientedParsed.items.filter(item=>item.item_type==='item').length>pageParsed.items.filter(item=>item.item_type==='item').length)page=oriented}
  }
  pages.push({data:page,image:prepared});
 }
 const words=pages.flatMap(p=>p.data.words),lineGroups=pages.flatMap(p=>p.data.lines),lines=lineGroups.map(row=>row.map(w=>w.text).join(' ')),text=lines.join('\n'),confidence=words.length?words.reduce((n,w)=>n+w.confidence,0)/words.length:0,parsed=parseReceiptText(text,confidence,words,lineGroups);if(!text.trim()){parsed.warnings=[...new Set([...parsed.warnings,'OCR returned no readable text.'])]}
 await refineItemNames(parsed.items,pages,{dir,tesseract,tessdata,language});
 let result={...parsed,status:parsed.warnings.length?'complete_with_warnings':'complete',engine:'tesseract'};
 const items=result.items.filter(item=>item.item_type==='item');
 const subtotalItems=items.reduce((sum,item)=>sum+item.amount_paise,0);
 const reconciles=!result.fields.stated_total_paise||Math.abs(result.fields.stated_total_paise-subtotalItems)<=50;
 const poor=result.confidence<.72||items.length===0||!reconciles||result.warnings.some(w=>/unrecognized|missing|incomplete|differences/i.test(w));
 if(geminiFallback&&geminiConsent&&(poor||(geminiFallback==='manual'))){
  try{
   const gemini=await processGeminiFallback({sourcePath,mime,model:geminiModel});
   gemini.warnings=[...new Set([...(gemini.warnings||[]),'Extracted using Gemini fallback; an administrator must verify all values.'])];
   result={...gemini,status:'complete_with_warnings',engine:'gemini'};
  }catch(error){result.gemini_error={code:error.code||'GEMINI_ERROR',message:error.message};result.warnings=[...new Set([...(result.warnings||[]),`Gemini fallback unavailable: ${error.message}`])]}
 }
 return result;
 }catch(error){const command=error.command||error.path||(/\.pdf$/i.test(sourcePath)?pdfToPpm:tesseract),code=error.code||'UNKNOWN',detail=`${code} for "${command}": ${error.message||'No additional operating system error.'}`;throw Object.assign(new Error(`${code==='ENOENT'||code==='EACCES'||code==='EPERM'?'OCR unavailable':'Receipt OCR failed'}: ${detail}`),{status:['ENOENT','EACCES','EPERM'].includes(code)?'unavailable':'failed',code,command,cause:error})}finally{await rm(dir,{recursive:true,force:true})}
}
