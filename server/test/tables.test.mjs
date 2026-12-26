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
const session = table => api(`/tables/${table.table_code}/session?token=${table.session_token}`);
const action = (table, name, data = {}, role = cashier) =>
  api(`/pos/tables/${table.id}/${name}`, { sessionToken: table.session_token, ...data }, 'POST', role);
const place = (table, items, extra = {}) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(), ...extra,
});
const fries = { menuItemId: 4, quantity: 1, expectedUnitPrice: 120 };
const coffee = { menuItemId: 5, quantity: 1, expectedUnitPrice: 90 };

test('多人同桌送單可分辨點餐人，移桌與併桌保留訂單、服務及人數並同時換發桌次', async () => {
  const source = await desk('A1');
  const target = await desk('A2');
  const other = await desk('B1');
  const move = (from, to, role = cashier, overrides = {}) => action(from, 'transfer', {
    destinationId: to.id, destinationToken: to.session_token,
    mode: to.status === 'AVAILABLE' ? 'MOVE' : 'MERGE',
    guestCount: from.guest_count + to.guest_count,
    sourceCount: from.guest_count, destinationCount: to.guest_count,
    orderIds: [...from.orders, ...to.orders].map(o => o.id), ...overrides,
  }, role);
  await action(source, 'open', { guestCount: 2 });
  const key = randomUUID();
  const first = await place(source, [fries], { guestLabel: '小明', requestId: key });
  assert.equal(first.data.order.guest_label, '小明');
  assert.equal((await place(source, [fries], { guestLabel: '小美', requestId: key })).status, 409);
  await place(source, [coffee], { guestLabel: '小美' });
  assert.deepEqual((await session(source)).data.orders.map(o => o.guest_label), ['小美', '小明']);
  assert.equal((await move(source, target)).status, 409);
  const current = await desk('A1');
  assert.equal((await move(current, target, chef)).status, 403);
  assert.equal((await move(current, target, boss)).status, 403);
  assert.equal((await move(current, target, cashier, { destinationToken: 'expired' })).status, 409);
  await api('/tables/A1/requests', { sessionToken: current.session_token, requestId: randomUUID(), kind: 'WATER' });
  const race = await Promise.all([move(current, target), move(current, target)]);
  assert.deepEqual(race.map(r => r.status).sort(), [200,409]);
  assert.equal((await session(source)).status, 403);
  assert.equal((await session(target)).status, 403);
  assert.equal((await desk('A1')).status, 'AVAILABLE');
  const moved = await desk('A2');
  assert.equal(moved.unpaid_total, 210);
  assert.equal(moved.requests[0].kind, 'WATER');
  assert.equal(moved.opened_at, current.opened_at);
  await action(other, 'open', { guestCount: 2 });
  await place(other, [coffee]);
  const occupied = await desk('B1');
  assert.equal((await move(occupied, moved, cashier, { mode: 'MOVE' })).status, 409);
  assert.equal((await move(occupied, moved, cashier, { guestCount: 5 })).status, 400);
  assert.equal((await move(occupied, moved)).status, 200);
  assert.equal((await session(moved)).status, 403);
  const merged = await desk('A2');
  assert.equal(merged.guest_count, 4);
  assert.equal(merged.unpaid_total, 300);
  assert.equal(merged.orders.length, 3);
  assert.equal(merged.requests.length, 1);
  const tickets = (await get('/orders/active', chef)).orders;
  assert.ok(tickets.every(o => o.table_code === 'A2'));
  assert.equal((await session(merged)).data.orders.find(o => o.id === first.data.order.id).guest_label, '小明');
});
