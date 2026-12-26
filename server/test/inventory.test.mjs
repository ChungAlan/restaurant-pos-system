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
const place = (table, items, extra = {}) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(), ...extra,
});
const fries = { menuItemId: 4, quantity: 1, expectedUnitPrice: 120 };
const coffee = { menuItemId: 5, quantity: 1, expectedUnitPrice: 90 };

const inventory = () => get('/admin/inventory', boss);
const link = async (id, parts, role = boss) => {
  const item = (await inventory()).items.find(row => row.id === id);
  return api('/admin/recipes/' + id, { parts, revision: item.revision }, 'PUT', role);
};
const cancel = (order, expectedStatus = 'PENDING', pending) => api('/orders/' + order.id + '/status',
  { status: 'CANCELLED', expectedStatus, expectedPendingIds: pending }, 'PATCH', cashier);

test('共用原料不足整單回滾，兩桌搶最後一份，配方改動後按舊快照回補', async () => {
  const stock = { name: '海鹽', unit: 'g', stock: 10, threshold: 5, unitCost: 0.25 };
  assert.equal((await api('/admin/ingredients', stock, 'POST', chef)).status, 403);
  const added = await api('/admin/ingredients', stock, 'POST', boss);
  assert.equal(added.status, 201);
  const part = { ingredientId: added.data.id, quantity: 6 };
  assert.equal((await link(4, [part], cashier)).status, 403);
  assert.equal((await link(4, [part, part])).status, 400);
  assert.equal((await link(4, [part])).status, 200);
  assert.equal((await link(5, [part])).status, 200);
  const count = async () => (await inventory()).ingredients[0].stock;
  const available = async () => (await get('/menu')).items.find(i => i.id === 4).stock;
  assert.equal(await available(), 1);
  const a = await desk('A1'), b = await desk('A2');
  assert.equal((await place(a, [fries, coffee])).status, 409);
  assert.equal(await count(), 10);
  const race = await Promise.all([place(a, [fries]), place(b, [fries])]);
  assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
  assert.equal(await count(), 4);
  assert.equal(await available(), 0);
  assert.equal((await link(4, [{ ...part, quantity: 2 }])).status, 200);
  const order = race.find(r => r.status === 201).data.order;
  assert.equal((await cancel(order)).status, 200);
  assert.equal((await cancel(order)).status, 409);
  assert.equal(await count(), 10);
  assert.equal(await available(), 5);

  const row = (await inventory()).ingredients[0];
  const update = () => api('/admin/ingredients/' + row.id, {
    revision: row.revision, stock: 20, unitCost: 0.35, threshold: 10, reason: '補貨',
  }, 'PATCH', boss);
  assert.equal((await update()).status, 200);
  assert.equal((await update()).status, 409);
  const mixed = (await place(a, [fries, coffee])).data.order;
  assert.equal(await count(), 12);
  assert.equal((await api(`/orders/${mixed.id}/items/${mixed.items[0].id}/status`, {
    status: 'PREPARING', expectedStatus: 'PENDING',
  }, 'PATCH', chef)).status, 200);
  assert.equal((await cancel(mixed, 'PREPARING', [mixed.items[1].id])).status, 200);
  assert.equal(await count(), 18);
  assert.equal((await inventory()).movements[0].delta, 6);
  assert.equal((await link(4, [])).status, 200);
});
