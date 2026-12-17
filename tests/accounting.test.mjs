import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateExpense, calculateBalances, parseRupeesToPaise } from '../lib/accounting.mjs';

test('rupee input converts to paise without decimal rounding',()=>{
  assert.equal(parseRupeesToPaise('679.00'),67900);
  assert.equal(parseRupeesToPaise('10.01'),1001);
  assert.equal(parseRupeesToPaise('0.01'),1);
  assert.equal(parseRupeesToPaise('1.001'),null);
  assert.equal(parseRupeesToPaise('-1'),null);
});

test('equal split distributes remainder paise deterministically',()=>{
  const split=allocateExpense({method:'equal',totalPaise:1001,participants:['c','a','b'],memberOrder:['a','b','c']});
  assert.deepEqual(split.rows.map(row=>[row.userId,row.amountPaise]),[['a',334],['b',334],['c',333]]);
  assert.equal(split.allocatedPaise,1001);assert.equal(split.unallocatedPaise,0);assert.equal(split.status,'complete');
});

test('incomplete responsibilities stay pending while member balances reconcile',()=>{
  const ledger=calculateBalances({members:[{id:'a',name:'A',avatar:'orbit'},{id:'b',name:'B',avatar:'peach'}],expenses:[{
    totalPaise:67900,payers:[{userId:'a',amountPaise:67900}],allocations:[{userId:'b',amountPaise:57900}],
  }]});
  assert.equal(ledger.pendingAllocationPaise,10000);
  assert.equal(ledger.netSumPaise,0);
  assert.equal(ledger.balances.find(row=>row.id==='a').netPaise,57900);
  assert.equal(ledger.balances.find(row=>row.id==='b').netPaise,-57900);
});
