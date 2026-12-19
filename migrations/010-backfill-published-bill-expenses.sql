-- Published receipts created before the bill-to-ledger link was enforced need
-- one linked pending expense so group spending and history include the bill.
INSERT INTO expenses(
  id,group_id,created_by,title,description,note,expense_date,category,total_paise,
  allocation_method,status,version,idempotency_key,request_hash,created_at,updated_at,source_bill_id
)
SELECT lower(hex(randomblob(16))),b.group_id,b.uploaded_by,
       COALESCE(NULLIF(b.restaurant_name,''),'Restaurant bill'),
       'Smart bill '||b.id,'',COALESCE(b.bill_date,substr(b.created_at,1,10)),
       'food',b.stated_total_paise,'individual','incomplete',1,
       'bill-'||b.id,lower(hex(randomblob(32))),b.created_at,b.updated_at,b.id
FROM bills b JOIN groups g ON g.id=b.group_id
WHERE b.status IN ('published','finalized')
  AND b.deleted_at IS NULL
  AND g.deleted_at IS NULL
  AND b.stated_total_paise>0
  AND NOT EXISTS(SELECT 1 FROM expenses e WHERE e.source_bill_id=b.id);

INSERT INTO expense_payers(expense_id,user_id,amount_paise)
SELECT e.id,e.created_by,e.total_paise
FROM expenses e JOIN bills b ON b.id=e.source_bill_id
WHERE NOT EXISTS(SELECT 1 FROM expense_payers p WHERE p.expense_id=e.id);

INSERT INTO expense_lines(
  id,expense_id,label,line_type,quantity_milli,unit_amount_paise,amount_paise,
  position,metadata_json,created_at
)
SELECT lower(hex(randomblob(16))),e.id,e.title,'bill_item',NULL,NULL,e.total_paise,
       0,json_object('bill_id',b.id),e.created_at
FROM expenses e JOIN bills b ON b.id=e.source_bill_id
WHERE NOT EXISTS(SELECT 1 FROM expense_lines l WHERE l.expense_id=e.id);

INSERT INTO expense_audit(id,expense_id,actor_id,action,from_version,to_version,before_json,after_json,created_at)
SELECT lower(hex(randomblob(16))),e.id,e.created_by,'created',NULL,1,NULL,
       json_object('title',e.title,'total_paise',e.total_paise,'source_bill_id',b.id),e.created_at
FROM expenses e JOIN bills b ON b.id=e.source_bill_id
WHERE NOT EXISTS(SELECT 1 FROM expense_audit a WHERE a.expense_id=e.id);
