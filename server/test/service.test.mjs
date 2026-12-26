import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { api, base, loginAs, startServer } from './environment.mjs';

let cashier, chef, boss;
before(async () => {
  await startServer();
  [cashier, chef, boss] = await Promise.all(['cashier', 'chef', 'boss'].map(loginAs));
});

const tables = async () => (await api('/pos/tables', undefined, 'GET', cashier)).data.tables;
const desk = async code => (await tables()).find(table => table.table_code === code);
const session = table => api(`/tables/${table.table_code}/session?token=${table.session_token}`);
const action = (table, name, data = {}, token = cashier, method = 'POST') =>
  api(`/pos/tables/${table.id}/${name}`, { sessionToken: table.session_token, ...data }, method, token);
const open = (table, guestCount, token) => action(table, 'open', { guestCount }, token);
const guests = (table, expectedGuestCount, guestCount) =>
  action(table, 'guests', { guestCount, expectedGuestCount }, cashier, 'PATCH');
const place = (table, items) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(),
});
const fries = { menuItemId: 4, quantity: 2, expectedUnitPrice: 120 };
const statuses = results => results.map(r => r.status).sort();

test('只有外場可開桌與調整人數，檢查容量、競爭和桌次，保留掃碼直接送單', async () => {
  const table = await desk('A1');
  for (const role of [chef, boss]) {
    assert.equal((await open(table, 1, role)).status, 403);
  }
  for (const n of [0, 1.2, '1', table.capacity + 1]) {
    assert.equal((await open(table, n)).status, 400);
  }
  assert.deepEqual(statuses(await Promise.all([open(table, 2), open(table, 2)])), [200, 409]);
  const opened = await desk('A1');
  assert.equal(opened.status, 'OCCUPIED');
  assert.equal(opened.guest_count, 2);
  assert.ok(Date.parse(opened.opened_at));
  assert.equal((await session(table)).data.table.guestCount, 2);
  assert.equal((await guests(table, 2, 1)).status, 200);
  assert.equal((await guests(table, 2, 2)).status, 409);
  assert.equal((await guests(table, 1, 3)).status, 400);
  assert.equal((await desk('A1')).opened_at, opened.opened_at);
  assert.equal((await action(table, 'clear')).status, 200);
  assert.equal((await open(table, 1)).status, 409);
  const next = await desk('A1');
  assert.equal(next.guest_count, null);
  assert.equal(next.opened_at, null);
  assert.equal((await place(next, [fries])).status, 201);
  assert.equal((await desk('A1')).guest_count, null);
  assert.ok(Date.parse((await desk('A1')).opened_at));
  assert.equal((await guests(next, null, 2)).status, 200);
  assert.equal((await session(next)).data.table.guestCount, 2);
});

const call = (table, kind, note = '', requestId = randomUUID()) =>
  api(`/tables/${table.table_code}/requests`, { sessionToken: table.session_token, kind, note, requestId });
const cancel = (table, id) =>
  api(`/tables/${table.table_code}/requests/${id}/cancel`, { sessionToken: table.session_token });
const handle = (table, id, status, role = cashier) =>
  action(table, 'requests/' + id, { status }, role, 'PATCH');

test('同桌呼叫去重，跨桌與錯誤職務不能處理，外場接手、完成和顧客撤回皆會同步', async t => {
  const table = await desk('B1');
  const other = await desk('B2');
  assert.equal((await call(table, 'WATER')).status, 409);
  await open(table, 3);
  await open(other, 2);
  assert.equal((await call({ ...table, session_token: 'wrong' }, 'WATER')).status, 403);
  assert.equal((await call(table, 'invalid')).status, 400);
  assert.equal((await call(table, 'WATER', 'x'.repeat(81))).status, 400);
  const { io } = createRequire(new URL('../../client/package.json', import.meta.url))('socket.io-client');
  const wait = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(5000) });
  async function connect(auth) {
    const client = io(base, { auth, transports: ['websocket'], forceNew: true, reconnection: false });
    t.after(() => client.disconnect());
    await wait(client, 'connect');
    return client;
  }
  const pos = await connect({ token: cashier });
  assert.ok(await pos.timeout(3000).emitWithAck('join_room', 'pos'));
  const guest = await connect({ tableCode: 'B1', sessionToken: table.session_token });
  const neighbor = await connect({ tableCode: 'B2', sessionToken: other.session_token });
  const unexpected = [];
  neighbor.on('table_updated', data => unexpected.push(data));
  const notify = Promise.all([wait(pos, 'table_updated'), wait(guest, 'table_updated')]);
  const key = randomUUID();
  const calls = await Promise.all([call(table, 'WATER', '三杯', key), call(table, 'WATER', '三杯', key)]);
  assert.deepEqual(statuses(calls), [200, 201]);
  await notify;
  const [entry] = (await desk('B1')).requests;
  assert.equal(entry.note, '三杯');
  assert.equal(entry.status, 'PENDING');
  assert.equal((await call(table, 'WATER')).status, 409);
  assert.equal((await call(table, 'UTENSILS', '', key)).status, 409);
  assert.equal((await cancel(other, entry.id)).status, 409);
  assert.equal((await handle(other, entry.id, 'ACCEPTED')).status, 409);
  assert.equal((await handle(table, entry.id, 'ACCEPTED', chef)).status, 403);
  assert.equal((await handle(table, entry.id, 'ACCEPTED', boss)).status, 403);
  assert.equal((await handle(table, entry.id, 'COMPLETED')).status, 409);
  const update = wait(guest, 'table_updated');
  const race = await Promise.all([handle(table, entry.id, 'ACCEPTED'), handle(table, entry.id, 'ACCEPTED')]);
  assert.deepEqual(statuses(race), [200, 409]);
  await update;
  assert.equal((await session(table)).data.requests[0].status, 'ACCEPTED');
  assert.ok((await desk('B1')).requests[0].accepted_by_name);
  assert.equal((await cancel(table, entry.id)).status, 409);
  assert.equal((await handle(table, entry.id, 'COMPLETED')).status, 200);
  assert.equal((await call(table, 'WATER', '三杯', key)).status, 200);
  assert.equal((await session(table)).data.requests[0].status, 'COMPLETED');
  assert.deepEqual((await desk('B1')).requests, []);
  const again = await call(table, 'WATER');
  assert.equal(again.status, 201);
  assert.equal((await cancel(table, again.data.id)).status, 200);
  assert.equal((await session(table)).data.requests[0].status, 'CANCELLED');
  assert.deepEqual(unexpected, []);
  await call(table, 'ASSISTANCE');
  assert.equal((await action(table, 'clear')).status, 200);
  assert.equal((await call(table, 'WATER')).status, 403);
  const next = await desk('B1');
  assert.deepEqual((await session(next)).data.requests, []);
  assert.deepEqual(next.requests, []);
});

test('備妥即可逐項送餐，拒絕重複或越權，部分已送不得取消或提前結帳', async () => {
  const table = await desk('A2');
  await open(table, 3);
  const coffee = { menuItemId: 5, expectedUnitPrice: 90, quantity: 1 };
  const { order } = (await place(table, [fries, coffee])).data;
  const update = (index, expectedStatus, status, token = chef) =>
    api(`/orders/${order.id}/items/${order.items[index].id}/status`, { expectedStatus, status }, 'PATCH', token);
  const serve = (index, token = cashier) => update(index, 'READY', 'SERVED', token);
  const pay = () => action(table, 'checkout', { orderIds: [order.id], expectedTotal: 330, amountPaid: 350, method: 'CASH' });
  assert.equal((await serve(0)).status, 409);
  await update(0, 'PENDING', 'PREPARING');
  await update(0, 'PREPARING', 'READY');
  assert.equal((await serve(0, chef)).status, 403);
  assert.equal((await serve(0, boss)).status, 403);
  assert.deepEqual(statuses(await Promise.all([serve(0), serve(0)])), [200, 409]);
  const current = (await desk('A2')).orders[0];
  assert.equal(current.status, 'PREPARING');
  assert.ok(Date.parse(current.items[0].served_at));
  assert.deepEqual(current.items.map(i => i.status), ['SERVED','PENDING']);
  const kds = (await api('/orders/active', undefined, 'GET', chef)).data.orders;
  assert.deepEqual(kds.find(o => o.id === order.id).items.map(i => i.id), [order.items[1].id]);
  assert.equal((await api('/orders/' + order.id + '/status', {
    expectedStatus: 'PREPARING', status: 'CANCELLED', expectedPendingIds: [order.items[1].id],
  }, 'PATCH', cashier)).status, 409);
  assert.equal((await pay()).status, 409);
  await update(1, 'PENDING', 'PREPARING');
  assert.equal((await update(1, 'PREPARING', 'READY')).data.status, 'READY');
  assert.equal((await pay()).status, 409);
  assert.equal((await serve(1)).data.status, 'SERVED');
  await call(table, 'WATER');
  await call(table, 'CHECKOUT');
  const result = await pay();
  assert.equal(result.data.receipt.changeGiven, 20);
  assert.deepEqual((await session(table)).data.requests.map(r => r.status), ['COMPLETED', 'CANCELLED']);
  assert.deepEqual((await desk('A2')).requests, []);
  assert.equal((await call(table, 'WATER')).status, 409);
  assert.equal((await guests(table, 3, 4)).status, 409);
  assert.equal((await action(table, 'clear')).status, 200);
});
