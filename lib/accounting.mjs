export const EXPENSE_CATEGORIES = Object.freeze({
  food: 'Food & Restaurants', groceries: 'Groceries', travel: 'Travel',
  accommodation: 'Accommodation', shopping: 'Shopping',
  transportation: 'Transportation', entertainment: 'Entertainment', other: 'Other',
});
export const ALLOCATION_METHODS = Object.freeze(['equal', 'custom', 'individual']);
export const MAX_AMOUNT_PAISE = 100_000_000_000;

export function parseRupeesToPaise(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const source = String(value).trim();
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(source)) return null;
  const [rupees, fraction = ''] = source.split('.');
  const amount = Number(rupees) * 100 + Number((fraction + '00').slice(0, 2));
  return Number.isSafeInteger(amount) && amount > 0 && amount <= MAX_AMOUNT_PAISE ? amount : null;
}

export function allocateExpense({ method, totalPaise, participants, allocations, memberOrder }) {
  if (!ALLOCATION_METHODS.includes(method)) throw new Error('Choose an allocation method.');
  const order = new Map(memberOrder.map((memberId, index) => [memberId, index]));
  let result;
  if (method === 'equal') {
    if (!Array.isArray(participants) || participants.length === 0) throw new Error('Choose at least one member for an equal split.');
    const unique = [...new Set(participants)];
    if (unique.length !== participants.length) throw new Error('A member can only be selected once.');
    unique.sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));
    const base = Math.floor(totalPaise / unique.length), remainder = totalPaise % unique.length;
    result = unique.map((userId, index) => ({ userId, amountPaise: base + (index < remainder ? 1 : 0) }));
  } else {
    if (!Array.isArray(allocations) || allocations.length === 0) throw new Error('Add at least one member allocation.');
    const seen = new Set();
    result = allocations.map(row => {
      const userId = row?.user_id;
      if (typeof userId !== 'string' || !userId) throw new Error('Choose a member for each allocation.');
      if (seen.has(userId)) throw new Error('A member can only be allocated once per expense.');
      seen.add(userId);
      const amountPaise = Number.isSafeInteger(row.amount_paise) ? row.amount_paise : null;
      if (!amountPaise || amountPaise < 1 || amountPaise > MAX_AMOUNT_PAISE) throw new Error('Enter each member amount in whole paise.');
      return { userId, amountPaise };
    });
    result.sort((a, b) => (order.get(a.userId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.userId) ?? Number.MAX_SAFE_INTEGER) || a.userId.localeCompare(b.userId));
  }
  const allocatedPaise = result.reduce((sum, row) => sum + row.amountPaise, 0);
  if (!Number.isSafeInteger(allocatedPaise) || allocatedPaise > totalPaise) throw new Error('Member allocations cannot exceed the expense total.');
  if (result.length === 0 || result.some(row => row.amountPaise < 1)) throw new Error('Each selected member must receive at least one paisa.');
  return { rows: result, allocatedPaise, unallocatedPaise: totalPaise - allocatedPaise, status: allocatedPaise === totalPaise ? 'complete' : 'incomplete' };
}

export function calculateBalances({ members, expenses }) {
  const balances = new Map(members.map(member => [member.id, {
    id: member.id, name: member.name, avatar: member.avatar, role: member.role ?? null,
    former: member.role == null, paidPaise: 0, responsibilityPaise: 0,
    pendingAllocationPaise: 0, netPaise: 0,
  }]));
  let totalPaidPaise = 0, totalAllocatedPaise = 0, pendingAllocationPaise = 0;
  for (const expense of expenses) {
    const paidForExpense = expense.payers.reduce((sum, payer) => sum + payer.amountPaise, 0);
    if (paidForExpense !== expense.totalPaise) throw new Error('Ledger invariant failed: payer contributions do not equal the expense total.');
    const allocated = expense.allocations.reduce((sum, allocation) => sum + allocation.amountPaise, 0);
    const pending = expense.totalPaise - allocated;
    if (pending < 0) throw new Error('Ledger invariant failed: allocations exceed an expense total.');
    totalAllocatedPaise += allocated;
    pendingAllocationPaise += pending;
    for (const payer of expense.payers) {
      const row = balances.get(payer.userId);
      if (!row) throw new Error('Ledger invariant failed: an expense payer is missing.');
      row.paidPaise += payer.amountPaise; totalPaidPaise += payer.amountPaise;
    }
    for (const allocation of expense.allocations) {
      const row = balances.get(allocation.userId);
      if (!row) throw new Error('Ledger invariant failed: an allocated member is missing.');
      row.responsibilityPaise += allocation.amountPaise;
    }
    // Until an incomplete expense is fully allocated, its payer's unmatched
    // outlay is held as pending and is excluded from net member balances.
    // This keeps settled member balances at zero sum without assigning the gap.
    if (pending > 0) {
      const solePayer = expense.payers.length === 1 ? expense.payers[0] : null;
      if (!solePayer) throw new Error('Incomplete expenses need one payer until their full amount is allocated.');
      const row = balances.get(solePayer.userId);
      if (!row) throw new Error('Ledger invariant failed: an expense payer is missing.');
      row.pendingAllocationPaise += pending;
    }
  }
  let netSum = 0;
  for (const row of balances.values()) {
    row.netPaise = row.paidPaise - row.responsibilityPaise - row.pendingAllocationPaise;
    netSum += row.netPaise;
  }
  if (netSum !== 0) throw new Error(`Ledger invariant failed: group net balances total ${netSum} paise.`);
  if (totalPaidPaise !== totalAllocatedPaise + pendingAllocationPaise) throw new Error('Ledger invariant failed: group totals do not reconcile.');
  return { balances: [...balances.values()], totalPaidPaise, totalAllocatedPaise, pendingAllocationPaise, netSumPaise: netSum };
}
