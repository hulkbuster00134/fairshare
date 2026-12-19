import { createHash, randomBytes } from 'node:crypto';
import { EXPENSE_CATEGORIES, allocateExpense, parseRupeesToPaise, MAX_AMOUNT_PAISE } from './accounting.mjs';

const makeId = () => randomBytes(16).toString('hex');
const cleanText = (value, max) => typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().replace(/[<>]/g, '').slice(0, max)
  : '';
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const day = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    && value <= new Date().toISOString().slice(0, 10);
};

export function validateExpenseInput(input, memberRows, { allowKeys = true } = {}) {
  const invalid = message => { throw Object.assign(new Error(message), { status: 400 }); };
  const title = cleanText(input?.title, 100);
  const description = cleanText(input?.description, 500);
  const note = cleanText(input?.note, 500);
  if (title.length < 2) invalid('Expense titles need at least two characters.');
  if (!day(input?.expense_date)) invalid('Choose a valid expense date that is today or earlier.');
  if (!Object.hasOwn(EXPENSE_CATEGORIES, input?.category)) invalid('Choose an expense category.');
  const totalPaise = parseRupeesToPaise(typeof input?.total_amount === 'string' ? input.total_amount : String(input?.total_amount ?? ''));
  if (!totalPaise || totalPaise > MAX_AMOUNT_PAISE) invalid('Enter an amount greater than ₹0 with no more than two decimal places.');
  const memberIds = memberRows.map(row => row.id);
  const memberSet = new Set(memberIds);
  const payerId = input?.payer_id;
  if (typeof payerId !== 'string' || !memberSet.has(payerId)) invalid('Choose a current group member who paid.');
  const method = input?.allocation_method;
  let allocation;
  try { allocation = allocateExpense({ method, totalPaise, participants: input?.participants, allocations: input?.allocations, memberOrder: memberIds }); }
  catch(error) { invalid(error.message); }
  for (const row of allocation.rows) if (!memberSet.has(row.userId)) invalid('Every responsible person must belong to this group.');
  let idempotencyKey = null;
  if (allowKeys) {
    idempotencyKey = typeof input?.idempotency_key === 'string' ? input.idempotency_key : '';
    if (!/^[a-zA-Z0-9-]{16,80}$/.test(idempotencyKey)) invalid('This submission is missing a valid request key. Please try again.');
  }
  const canonical = { title, description, note, expense_date: input.expense_date, category: input.category, totalPaise, payerId, method,
    allocation: allocation.rows.map(row => ({ userId: row.userId, amountPaise: row.amountPaise })) };
  return { ...canonical, allocation, idempotencyKey, requestHash: sha(canonical) };
}

function expenseHeader(db, expenseId) {
  return db.prepare(`SELECT e.*, creator.name AS creator_name FROM expenses e JOIN users creator ON creator.id=e.created_by WHERE e.id=?`).get(expenseId) || null;
}

function getLineParts(db, expenseId) {
  const lines = db.prepare('SELECT * FROM expense_lines WHERE expense_id=? ORDER BY position').all(expenseId);
  return lines.map(line => ({ ...line, allocations: db.prepare(`SELECT a.id,a.user_id,a.amount_paise,a.quantity_milli,a.share_basis_points,a.allocation_method,u.name,u.avatar
      FROM expense_allocations a JOIN users u ON u.id=a.user_id WHERE a.expense_line_id=? ORDER BY u.name COLLATE NOCASE`).all(line.id) }));
}

function detailsFromHeader(db, header) {
  const { idempotency_key, request_hash, ...publicHeader } = header;
  const payers = db.prepare(`SELECT p.user_id,p.amount_paise,u.name,u.avatar FROM expense_payers p JOIN users u ON u.id=p.user_id WHERE p.expense_id=? ORDER BY u.name COLLATE NOCASE`).all(header.id);
  const lines = getLineParts(db, header.id);
  const map = new Map();
  for (const line of lines) for (const allocation of line.allocations) {
    const current = map.get(allocation.user_id) || { user_id: allocation.user_id, name: allocation.name, avatar: allocation.avatar, amount_paise: 0, quantity_milli: 0 };
    current.amount_paise += allocation.amount_paise;
    current.quantity_milli += allocation.quantity_milli || 0;
    map.set(allocation.user_id, current);
  }
  const allocations = [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  const allocatedPaise = allocations.reduce((sum, row) => sum + row.amount_paise, 0);
  return { ...publicHeader, payers, allocations, lines, allocated_paise: allocatedPaise, unallocated_paise: header.total_paise - allocatedPaise };
}

export function getExpense(db, groupId, expenseId) {
  const header = db.prepare('SELECT e.*, creator.name AS creator_name FROM expenses e JOIN users creator ON creator.id=e.created_by WHERE e.id=? AND e.group_id=? AND e.voided_at IS NULL').get(expenseId, groupId);
  return header ? detailsFromHeader(db, header) : null;
}

export function snapshotExpense(db, expenseId) {
  const expense = db.prepare('SELECT * FROM expenses WHERE id=?').get(expenseId);
  if (!expense) return null;
  const details = detailsFromHeader(db, expense);
  return {
    title: details.title, description: details.description, note: details.note,
    expense_date: details.expense_date, category: details.category,
    total_paise: details.total_paise, allocation_method: details.allocation_method,
    status: details.status, version: details.version,
    payers: details.payers.map(p => ({ user_id: p.user_id, amount_paise: p.amount_paise })),
    allocations: details.allocations.map(a => ({ user_id: a.user_id, amount_paise: a.amount_paise })),
  };
}

function insertParts(db, expense, payerId, allocation, timestamp) {
  db.prepare('INSERT INTO expense_payers(expense_id,user_id,amount_paise) VALUES(?,?,?)').run(expense.id, payerId, expense.totalPaise);
  const lineId = makeId();
  db.prepare(`INSERT INTO expense_lines(id,expense_id,label,line_type,quantity_milli,unit_amount_paise,amount_paise,position,metadata_json,created_at)
    VALUES(?,?,?,'manual',NULL,NULL,?,0,'{}',?)`).run(lineId, expense.id, expense.title, expense.totalPaise, timestamp);
  const statement = db.prepare(`INSERT INTO expense_allocations(id,expense_line_id,user_id,amount_paise,quantity_milli,share_basis_points,allocation_method,created_at)
    VALUES(?,?,?, ?,NULL,NULL,?,?)`);
  for (const row of allocation.rows) statement.run(makeId(), lineId, row.userId, row.amountPaise, expense.method, timestamp);
}

export function createExpense(db, { groupId, actorId, memberRows, input, timestamp = new Date().toISOString() }) {
  const validated = validateExpenseInput(input, memberRows);
  const existing = db.prepare('SELECT id,request_hash FROM expenses WHERE group_id=? AND created_by=? AND idempotency_key=?').get(groupId, actorId, validated.idempotencyKey);
  if (existing) {
    if (existing.request_hash !== validated.requestHash) throw Object.assign(new Error('This request key was already used for different expense details.'), { status: 409 });
    return { expense: getExpense(db, groupId, existing.id), duplicate: true };
  }
  const expenseId = makeId(), auditId = makeId();
  db.prepare(`INSERT INTO expenses(id,group_id,created_by,title,description,note,expense_date,category,total_paise,allocation_method,status,version,idempotency_key,request_hash,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`).run(expenseId, groupId, actorId, validated.title, validated.description, validated.note,
      validated.expense_date, validated.category, validated.totalPaise, validated.method, validated.allocation.status,
      validated.idempotencyKey, validated.requestHash, timestamp, timestamp);
  const record = { ...validated, id: expenseId };
  insertParts(db, record, validated.payerId, validated.allocation, timestamp);
  db.prepare(`INSERT INTO expense_audit(id,expense_id,actor_id,action,from_version,to_version,before_json,after_json,created_at)
    VALUES(?,?,?,'created',NULL,1,NULL,?,?)`).run(auditId, expenseId, actorId, JSON.stringify(snapshotExpense(db, expenseId)), timestamp);
  return { expense: getExpense(db, groupId, expenseId), duplicate: false };
}

export function updateExpense(db, { groupId, expenseId, actorId, memberRows, input, timestamp = new Date().toISOString() }) {
  const validated = validateExpenseInput(input, memberRows, { allowKeys: false });
  const current = db.prepare('SELECT * FROM expenses WHERE id=? AND group_id=?').get(expenseId, groupId);
  if (!current) throw Object.assign(new Error('Expense not found.'), { status: 404 });
  if (!Number.isSafeInteger(input.version) || input.version !== current.version) throw Object.assign(new Error('This expense changed since you opened it. Refresh and try your edit again.'), { status: 409 });
  const before = snapshotExpense(db, expenseId), nextVersion = current.version + 1;
  db.prepare(`UPDATE expenses SET title=?,description=?,note=?,expense_date=?,category=?,total_paise=?,allocation_method=?,status=?,version=?,request_hash=?,updated_at=? WHERE id=?`)
    .run(validated.title, validated.description, validated.note, validated.expense_date, validated.category, validated.totalPaise,
      validated.method, validated.allocation.status, nextVersion, validated.requestHash, timestamp, expenseId);
  db.prepare('DELETE FROM expense_payers WHERE expense_id=?').run(expenseId);
  db.prepare('DELETE FROM expense_lines WHERE expense_id=?').run(expenseId);
  insertParts(db, { ...validated, id: expenseId }, validated.payerId, validated.allocation, timestamp);
  const after = snapshotExpense(db, expenseId);
  db.prepare(`INSERT INTO expense_audit(id,expense_id,actor_id,action,from_version,to_version,before_json,after_json,created_at)
    VALUES(?,?,?,'updated',?,?,?,?,?)`).run(makeId(), expenseId, actorId, current.version, nextVersion, JSON.stringify(before), JSON.stringify(after), timestamp);
  return { expense: getExpense(db, groupId, expenseId), duplicate: false };
}

export function getMemberRows(db, groupId) {
  return db.prepare(`SELECT u.id,u.name,u.avatar,m.role,m.joined_at FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.joined_at,u.id`).all(groupId);
}

export function getExpenseMemberRows(db, groupId, expenseId) {
  const current = getMemberRows(db, groupId), ids = new Set(current.map(row => row.id));
  const former = db.prepare(`SELECT DISTINCT u.id,u.name,u.avatar,NULL AS role,NULL AS joined_at FROM users u JOIN (
    SELECT p.user_id FROM expense_payers p JOIN expenses e ON e.id=p.expense_id WHERE e.group_id=? AND e.id=?
    UNION SELECT a.user_id FROM expense_allocations a JOIN expense_lines l ON l.id=a.expense_line_id JOIN expenses e ON e.id=l.expense_id WHERE e.group_id=? AND e.id=?
  ) x ON x.user_id=u.id`).all(groupId, expenseId, groupId, expenseId);
  return [...current, ...former.filter(row => !ids.has(row.id))];
}

export function getGroupLedger(db, groupId) {
  const current = getMemberRows(db, groupId), ids = new Set(current.map(row => row.id));
  const historical = db.prepare(`SELECT DISTINCT u.id,u.name,u.avatar,NULL AS role FROM users u JOIN (
    SELECT p.user_id FROM expense_payers p JOIN expenses e ON e.id=p.expense_id WHERE e.group_id=?
    UNION SELECT a.user_id FROM expense_allocations a JOIN expense_lines l ON l.id=a.expense_line_id JOIN expenses e ON e.id=l.expense_id WHERE e.group_id=?
  ) x ON x.user_id=u.id`).all(groupId, groupId);
  const members = [...current, ...historical.filter(row => !ids.has(row.id))];
  const balances = new Map(members.map(member=>[member.id,{id:member.id,name:member.name,avatar:member.avatar,role:member.role??null,former:member.role==null,paidPaise:0,responsibilityPaise:0,pendingAllocationPaise:0,netPaise:0}]));
  const paidRows=db.prepare(`SELECT p.user_id,SUM(p.amount_paise) amount FROM expense_payers p JOIN expenses e ON e.id=p.expense_id WHERE e.group_id=? AND e.voided_at IS NULL GROUP BY p.user_id`).all(groupId);
  const allocationRows=db.prepare(`SELECT a.user_id,SUM(a.amount_paise) amount FROM expense_allocations a JOIN expense_lines l ON l.id=a.expense_line_id JOIN expenses e ON e.id=l.expense_id WHERE e.group_id=? AND e.voided_at IS NULL GROUP BY a.user_id`).all(groupId);
  const pendingRows=db.prepare(`SELECT p.user_id,SUM(e.total_paise-COALESCE(x.allocated,0)) amount
    FROM expenses e JOIN expense_payers p ON p.expense_id=e.id
    LEFT JOIN (SELECT l.expense_id,SUM(a.amount_paise) allocated FROM expense_lines l JOIN expense_allocations a ON a.expense_line_id=l.id GROUP BY l.expense_id) x ON x.expense_id=e.id
    WHERE e.group_id=? AND e.status='incomplete' AND e.voided_at IS NULL GROUP BY p.user_id`).all(groupId);
  let totalPaidPaise=0,totalAllocatedPaise=0,pendingAllocationPaise=0;
  for(const row of paidRows){const target=balances.get(row.user_id);if(target)target.paidPaise=row.amount;totalPaidPaise+=row.amount}
  for(const row of allocationRows){const target=balances.get(row.user_id);if(target)target.responsibilityPaise=row.amount;totalAllocatedPaise+=row.amount}
  for(const row of pendingRows){const target=balances.get(row.user_id);if(target)target.pendingAllocationPaise=row.amount;pendingAllocationPaise+=row.amount}
  let netSumPaise=0;
  for(const row of balances.values()){row.netPaise=row.paidPaise-row.responsibilityPaise-row.pendingAllocationPaise;netSumPaise+=row.netPaise}
  if(netSumPaise!==0||totalPaidPaise!==totalAllocatedPaise+pendingAllocationPaise)throw new Error('Ledger invariant failed: group paid, allocated, pending, and member balances do not reconcile.');
  const totalPaise = db.prepare('SELECT COALESCE(SUM(total_paise),0) AS n,COUNT(*) AS c,SUM(status=\'incomplete\') AS incomplete FROM expenses WHERE group_id=? AND voided_at IS NULL').get(groupId);
  return { balances:[...balances.values()],totalPaidPaise,totalAllocatedPaise,pendingAllocationPaise,netSumPaise,totalPaise:totalPaise.n,expenseCount:totalPaise.c,incompleteCount:totalPaise.incomplete||0 };
}

export function listGroupExpenses(db, groupId, limit = 50, offset = 0) {
  const safeLimit=Math.max(1,Math.min(100,Math.floor(Number(limit)||50)));
  const safeOffset=Math.max(0,Math.floor(Number(offset)||0));
  return db.prepare(`SELECT e.*,creator.name AS creator_name FROM expenses e JOIN users creator ON creator.id=e.created_by WHERE e.group_id=? AND e.voided_at IS NULL ORDER BY e.expense_date DESC,e.created_at DESC,e.id DESC LIMIT ${safeLimit} OFFSET ${safeOffset}`).all(groupId)
    .map(header => detailsFromHeader(db, header));
}

export function getExpenseAudits(db, expenseId) {
  return db.prepare('SELECT a.id,a.actor_id,u.name AS actor_name,a.action,a.from_version,a.to_version,a.before_json,a.after_json,a.created_at FROM expense_audit a JOIN users u ON u.id=a.actor_id WHERE a.expense_id=? ORDER BY a.created_at DESC').all(expenseId);
}
