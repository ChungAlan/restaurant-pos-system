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

const report = (days = 7) => get('/admin/operations?days=' + days, boss);

test('進階分析分開計算折抵、退款、人均、製作及服務時間，只以完整配方推算毛利', async () => {
  for (const role of [cashier, chef]) {
    assert.equal((await api('/admin/operations', undefined, 'GET', role)).status, 403);
  }
  assert.equal((await api('/admin/operations?days=0', undefined, 'GET', boss)).status, 400);
  const empty = await report(90);
  assert.equal(empty.sales.net, 0);
  assert.equal(empty.sales.growth, null);
  assert.equal(empty.cost.profit, null);
  assert.equal(empty.visits.perGuest, null);
  assert.equal(empty.service.responseSeconds, null);
  const ingredient = await api('/admin/ingredients', {
    name: '馬鈴薯', unit: 'g', stock: 1000, threshold: 300, unitCost: 0.1,
  }, 'POST', boss);
  const catalog = await get('/admin/inventory', boss);
  assert.equal((await api('/admin/recipes/4', {
    revision: catalog.items.find(item => item.id === 4).revision,
    parts: [{ ingredientId: ingredient.data.id, quantity: 150 }],
  }, 'PUT', boss)).status, 200);
  const table = await desk('A1');
  assert.equal((await action(table, 'open', { guestCount: 2 })).status, 200);
  const service = await api('/tables/A1/requests', {
    sessionToken: table.session_token, kind: 'WATER', requestId: randomUUID(),
  });
  for (const status of ['ACCEPTED', 'COMPLETED']) {
    assert.equal((await api(`/pos/tables/${table.id}/requests/${service.data.id}`, {
      sessionToken: table.session_token, status,
    }, 'PATCH', cashier)).status, 200);
  }

  async function sell(deskRow, dishes, discount, gross) {
    const orderIds = [];
    for (const dish of dishes) {
      const { order } = (await place(deskRow, [dish])).data;
      orderIds.push(order.id);
      for (const status of ['PREPARING', 'READY', 'SERVED']) {
        assert.equal((await api('/orders/' + order.id + '/status', { status }, 'PATCH',
          status === 'SERVED' ? cashier : chef)).status, 200);
      }
    }
    const response = await action(deskRow, 'checkout', {
      orderIds, expectedTotal: gross, amountPaid: gross - discount, discount, method: 'CASH',
    });
    assert.equal(response.status, 200);
    return response.data.receipt.id;
  }

  await sell(table, [fries, fries], 40, 240);
  const receiptId = await sell(await desk('B1'), [coffee], 0, 90);
  const current = await report(30);
  assert.equal(current.sales.net, 290);
  assert.equal(current.sales.gross, 330);
  assert.equal(current.sales.discounts, 40);
  assert.equal(current.visits.count, 2);
  assert.equal(current.visits.known, 1);
  assert.equal(current.visits.guests, 2);
  assert.equal(current.visits.perGuest, 100);
  assert.equal(current.cost.covered, 2);
  assert.equal(current.cost.total, 30);
  assert.equal(current.cost.profit, 170);
  assert.equal(current.cost.margin, 85);
  assert.equal(current.service.completed, 1);
  assert.equal(typeof current.service.responseSeconds, 'number');
  assert.equal(current.stations.find(s => s.station === 'FRY').lines, 2);
  assert.equal((await api('/pos/receipts/' + receiptId + '/refund', { reason: '重複點飲品' }, 'POST', cashier)).status, 200);
  const final = await report();
  assert.equal(final.sales.refunds, 90);
  assert.equal(final.sales.net, 200);
  assert.equal(final.visits.count, 1);
  assert.equal(final.sales.net, (await get('/admin/analytics', boss)).kpi.totalRevenue);
});
