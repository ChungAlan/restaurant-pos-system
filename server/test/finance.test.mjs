import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { api, loginAs, startServer } from './environment.mjs';

let cashier, chef, boss;
before(async () => {
  await startServer();
  [cashier, chef, boss] = await Promise.all(['cashier', 'chef', 'boss'].map(loginAs));
});

const get = async (path, role = cashier) => (await api(path, undefined, 'GET', role)).data;
const desk = async code => (await get('/pos/tables')).tables.find(table => table.table_code === code);
const action = (table, name, data = {}, role = cashier) =>
  api(`/pos/tables/${table.id}/${name}`, { sessionToken: table.session_token, ...data }, 'POST', role);
const place = (table, items, extra = {}) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(), ...extra,
});
const fries = { menuItemId: 4, quantity: 1, expectedUnitPrice: 120 };
const coffee = { menuItemId: 5, quantity: 1, expectedUnitPrice: 90 };

test('開班後兩單折抵 10 元，混合收款 200 元，一次入帳、整筆退款與交班對帳', async () => {
  const shift = await api('/pos/shifts', { opening: 500 }, 'POST', cashier);
  assert.equal(shift.status, 201);
  assert.equal((await api('/pos/shifts', { opening: 500 }, 'POST', cashier)).status, 409);
  const table = await desk('A1');
  const ids = [];
  for (const dish of [fries, coffee]) {
    const { order } = (await place(table, [dish])).data;
    ids.push(order.id);
    for (const status of ['PREPARING','READY','SERVED']) {
      assert.equal((await api('/orders/' + order.id + '/status', { status }, 'PATCH',
        status === 'SERVED' ? cashier : chef)).status, 200);
    }
  }
  const bill = {
    orderIds: ids, expectedTotal: 210, method: 'CASH', amountPaid: 200, discount: 10,
    tenders: [{ method: 'CASH', amount: 80 }, { method: 'CARD', amount: 120 }],
  };
  for (const bad of [{ discount: -1 }, { discount: 211 }, { amountPaid: 199 }, { tenders: [] },
    { tenders: [{ method: 'CASH', amount: 201 }] }]) {
    assert.ok((await action(table, 'checkout', { ...bill, ...bad })).status >= 400);
  }
  const paid = await action(table, 'checkout', bill);
  assert.equal(paid.status, 200);
  const { receipt } = paid.data;
  assert.equal(receipt.totalDue, 200);
  assert.equal(receipt.discount, 10);
  assert.equal((await action(table, 'checkout', bill)).status, 409);
  const stats = await get('/admin/analytics', boss);
  assert.equal(stats.kpi.totalRevenue, 200);
  assert.equal(stats.reconciliation.mismatchCount, 0);
  assert.deepEqual(stats.paymentMethods.map(v => [v.method, v.totalAmount]), [['CARD',120],['CASH',80]]);
  const finance = await get('/pos/finance');
  assert.equal(finance.shift.expected, 580);
  assert.equal(finance.receipts[0].id, receipt.id);
  assert.equal(finance.receipts[0].items.length, 2);
  const refund = token => api('/pos/receipts/' + receipt.id + '/refund', { reason: '重複刷卡' }, 'POST', token);
  assert.equal((await refund(chef)).status, 403);
  const race = await Promise.all([refund(cashier), refund(cashier)]);
  assert.deepEqual(race.map(r => r.status).sort(), [200,409]);
  assert.equal((await get('/admin/analytics', boss)).kpi.totalRevenue, 0);
  assert.equal((await get('/pos/finance')).shift.expected, 500);
  const close = () => api('/pos/shifts/' + shift.data.id + '/close', { counted: 499 }, 'POST', cashier);
  assert.equal((await close()).data.difference, -1);
  assert.equal((await close()).status, 409);
  assert.equal((await get('/pos/finance')).shift, null);
});
