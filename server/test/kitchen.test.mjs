import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { api, base, loginAs, startServer } from './environment.mjs';

let boss, chef, cashier;
before(async () => {
  // 與 Linux CI 相同，刻意讓 API 主機和 MySQL 分處 UTC 與台灣時區。
  process.env.TZ = 'Etc/UTC';
  await startServer();
  [boss, chef, cashier] = await Promise.all(['boss', 'chef', 'cashier'].map(loginAs));
});

const get = (path, token) => api(path, undefined, 'GET', token);
const patch = (path, body, token) => api(path, body, 'PATCH', token);
const board = async station => (await get('/orders/active' + (station ? '?station=' + station : ''), chef)).data.orders;
const tables = async () => (await get('/pos/tables', cashier)).data.tables;
const desk = async code => (await tables()).find(t => t.table_code === code);
const place = (table, items) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(),
});
const dish = (menuItemId, expectedUnitPrice, quantity = 1) => ({ menuItemId, expectedUnitPrice, quantity });
const orderStatus = (id, expectedStatus, status, role = cashier, extra = {}) =>
  patch('/orders/' + id + '/status', { status, expectedStatus, ...extra }, role);

test('UTC 主機讀取台灣 MySQL，廚房新單計時與實際送單時間一致', async () => {
  const { order } = (await place(await desk('A1'), [dish(4, 120)])).data;
  try {
    const ticket = (await board('FRY')).find(row => row.id === order.id);
    assert.equal(ticket.created_at, order.created_at);
    const skew = Math.round((Date.parse(ticket.created_at) - Date.now()) / 1000);
    assert.ok(Math.abs(skew) < 60, `新訂單建立時間與實際送單相差 ${skew} 秒`);
  } finally {
    assert.equal((await orderStatus(order.id, 'PENDING', 'CANCELLED')).status, 200);
  }
});

test('老闆分配工作站，廚房只收到該站品項，後續改站不更動製作中的單', async () => {
  const { items } = (await get('/admin/menu', boss)).data;
  assert.deepEqual(items.map(item => item.station), ['HOT', 'HOT', 'FRY', 'FRY', 'DRINK', 'DRINK']);
  assert.equal((await patch('/admin/menu/5', { station: 'X' }, boss)).status, 400);
  assert.equal((await get('/orders/active?station=wrong', chef)).status, 400);
  const response = await place(await desk('A1'), [dish(1, 280), dish(4, 120), dish(5, 90)]);
  const { order } = response.data;
  assert.deepEqual(order.items.map(line => line.station), ['HOT', 'FRY', 'DRINK']);
  assert.equal((await patch('/admin/menu/5', { station: 'HOT' }, boss)).status, 200);
  for (const [i, station] of ['HOT', 'FRY', 'DRINK'].entries()) {
    const rows = await board(station);
    const found = rows.find(o => o.id === order.id);
    assert.deepEqual(found.items.map(line => line.id), [order.items[i].id]);
  }
  const extra = (await place(await desk('A1'), [dish(5, 90)])).data.order;
  assert.equal(extra.items[0].station, 'HOT');
  assert.ok(!(await board('DRINK')).some(o => o.id === extra.id));
  const mismatched = '/orders/' + extra.id + '/items/' + order.items[0].id + '/status';
  const change = { status: 'PREPARING', expectedStatus: 'PENDING' };
  assert.equal((await patch(mismatched, change)).status, 401);
  assert.equal((await patch(mismatched, change, chef)).status, 409);
  assert.equal((await patch('/admin/menu/5', { station: 'DRINK' }, boss)).status, 200);
  for (const { id } of [order, extra]) {
    assert.equal((await orderStatus(id, 'PENDING', 'CANCELLED')).status, 200);
  }
});

const advance = (order, i, from, to, token = chef) =>
  patch(`/orders/${order.id}/items/${order.items[i].id}/status`, { status: to, expectedStatus: from }, token);
const start = (order, i) => advance(order, i, 'PENDING', 'PREPARING');
const finish = (order, i) => advance(order, i, 'PREPARING', 'READY');

test('逐項開工及完成有時間紀錄，同品項只能接一次，跨站並行直到整單備齊才能上菜', async () => {
  const table = await desk('A1');
  const { order } = (await place(table, [dish(1, 280), dish(4, 120), dish(5, 90)])).data;
  const current = async () => (await board()).find(o => o.id === order.id);
  for (const role of [cashier, boss]) {
    assert.equal((await advance(order, 0, 'PENDING', 'PREPARING', role)).status, 403);
  }
  assert.equal((await finish(order, 0)).status, 409);
  assert.equal((await advance(order, 0, 'PENDING', 'READY')).status, 409);
  assert.equal((await advance(order, 0, undefined, 'PREPARING')).status, 400);
  const raced = await Promise.all([start(order, 0), start(order, 0)]);
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
  assert.equal((await orderStatus(order.id, 'PREPARING', 'READY', chef)).status, 409);
  assert.equal((await finish(order, 0)).data.status, 'PREPARING');
  const partial = await current();
  assert.deepEqual(partial.items.map(i => i.status), ['READY', 'PENDING', 'PENDING']);
  assert.equal(partial.items[1].started_at, null);
  assert.equal((await orderStatus(order.id, 'PREPARING', 'SERVED')).status, 409);
  const starts = await Promise.all([start(order, 1), start(order, 2)]);
  assert.ok(starts.every(r => r.status === 200));
  assert.equal((await orderStatus(order.id, 'PREPARING', 'READY', chef)).status, 409);
  const done = await Promise.all([finish(order, 1), finish(order, 2)]);
  assert.deepEqual(done.map(r => r.data.status).sort(), ['PREPARING', 'READY']);
  const complete = await current();
  assert.equal(complete.status, 'READY');
  assert.ok(complete.items.every(i => Date.parse(i.ready_at) >= Date.parse(i.started_at)));
  assert.equal((await orderStatus(order.id, 'READY', 'SERVED')).status, 200);
  assert.equal(await current(), undefined);
  assert.equal((await finish(order, 0)).status, 409);
});

test('取消部分製作的單只回補未開工數量，收銀確認期間若有人接單須重看明細', async () => {
  const stock = async () => (await get('/menu')).data.items.find(item => item.id === 1).stock;
  const before = await stock();
  const { order } = (await place(await desk('A1'), [
    { ...dish(1, 280), note: '少鹽' }, dish(1, 280, 2), dish(4, 120),
  ])).data;
  const cancel = expectedPendingIds => orderStatus(order.id, 'PREPARING', 'CANCELLED', cashier, { expectedPendingIds });
  assert.equal((await start(order, 0)).status, 200);
  assert.equal((await finish(order, 0)).status, 200);
  assert.equal((await start(order, 2)).status, 200);
  assert.equal((await cancel(undefined)).status, 409);
  assert.equal((await cancel([order.items[1].id, order.items[1].id])).status, 409);
  assert.equal((await cancel([order.items[1].id, order.items[2].id])).status, 409);
  assert.equal(await stock(), before - 3);
  assert.equal((await cancel([order.items[1].id])).status, 200);
  assert.equal((await cancel([order.items[1].id])).status, 409);
  assert.equal(await stock(), before - 1);
  assert.equal((await start(order, 1)).status, 409);
});

test('廚房換站後只收到本站新單，收銀不能訂閱，出餐進度也通知同單各站', async t => {
  const { io } = createRequire(new URL('../../client/package.json', import.meta.url))('socket.io-client');
  const wait = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(5000) });
  async function connect(token) {
    const socket = io(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    t.after(() => socket.disconnect());
    await wait(socket, 'connect');
    return socket;
  }
  const [kds, pos] = await Promise.all([connect(chef), connect(cashier)]);
  const join = (socket, room) => socket.timeout(3000).emitWithAck('join_room', room);
  assert.equal(await join(pos, 'kitchen:FRY'), false);
  assert.equal(await join(kds, 'kitchen:bad'), false);
  for (const room of ['kitchen', 'kitchen:DRINK', 'kitchen:FRY']) {
    assert.equal(await join(kds, room), true);
  }
  const received = [];
  kds.on('new_order', order => received.push(order.id));
  const table = await desk('A1');
  const coffee = (await place(table, [dish(5, 90)])).data.order;
  const incoming = wait(kds, 'new_order');
  const mixed = (await place(table, [dish(5, 90), dish(4, 120)])).data.order;
  const [notice] = await incoming;
  assert.equal(notice.id, mixed.id);
  assert.deepEqual(notice.items.map(i => i.station), ['FRY']);
  const changed = wait(kds, 'order_status_updated');
  await start(mixed, 0);
  assert.equal((await changed)[0].orderId, mixed.id);
  assert.deepEqual(received, [mixed.id]);
  await orderStatus(coffee.id, 'PENDING', 'CANCELLED');
  await orderStatus(mixed.id, 'PREPARING', 'CANCELLED', cashier, { expectedPendingIds: [mixed.items[1].id] });
});

test('廚房可標售完與恢復，不能改價、補庫存或上架，並防止舊狀態覆蓋新版', async () => {
  const menu = async () => (await get('/menu')).data.items.find(i => i.id === 1);
  const original = await menu();
  const path = '/kitchen/menu/1/availability';
  const update = { soldOut: true, expectedRevision: original.revision };
  assert.equal((await patch(path, update)).status, 401);
  for (const role of [boss, cashier]) {
    assert.equal((await patch(path, update, role)).status, 403);
  }
  assert.equal((await patch(path, { ...update, stock: 99, price: 1 }, chef)).status, 400);
  assert.equal((await patch(path, { soldOut: true }, chef)).status, 400);
  const table = await desk('A1');
  const existing = (await place(table, [dish(1, 280)])).data.order;
  const race = await Promise.all([patch(path, update, chef), patch(path, update, chef)]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const sold = await menu();
  assert.equal(sold.kitchen_sold_out, 1);
  assert.equal(sold.stock, original.stock - 1);
  assert.equal((await place(table, [dish(1, 280)])).status, 409);
  assert.equal((await orderStatus(existing.id, 'PENDING', 'CANCELLED')).status, 200);
  assert.equal((await menu()).kitchen_sold_out, 1);
  assert.equal((await menu()).stock, original.stock);
  assert.equal((await patch(path, { soldOut: false, expectedRevision: sold.revision }, chef)).status, 200);
  assert.equal((await menu()).kitchen_sold_out, 0);
  assert.equal((await patch('/admin/menu/1', { isAvailable: false }, boss)).status, 200);
  const hidden = (await get('/admin/menu', boss)).data.items.find(i => i.id === 1);
  assert.equal((await patch(path, { soldOut: false, expectedRevision: hidden.revision }, chef)).status, 409);
  assert.equal(await menu(), undefined);
  assert.equal((await patch('/admin/menu/1', { isAvailable: true }, boss)).status, 200);
});
