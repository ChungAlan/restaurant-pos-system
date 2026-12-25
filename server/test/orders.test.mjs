import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer, base, pool, api, sql, loginAs } from './environment.mjs';

const { io: connect } = createRequire(new URL('../../client/package.json', import.meta.url))('socket.io-client');
let kitchenToken;
let cashierToken;
let adminToken;
let nextTable = 0;

before(async () => {
  await startServer();
  kitchenToken = await loginAs('chef');
  cashierToken = await loginAs('cashier');
  adminToken = await loginAs('boss');
});

async function openTable() {
  const tableCode = 'TEST' + ++nextTable;
  const sessionToken = randomUUID();
  const { insertId: id } = await sql(
    'INSERT INTO dining_tables (table_code, session_token) VALUES (?, ?)', [tableCode, sessionToken]
  );
  return { id, tableCode, sessionToken };
}

async function menuItem(stock, price = 120) {
  const { insertId: menuItemId } = await sql(
    "INSERT INTO menu_items (name, category_id, price, stock) VALUES ('Test', 1, ?, ?)", [price, stock]
  );
  return { menuItemId, expectedUnitPrice: price, quantity: 1 };
}

async function stock(item) {
  return (await sql('SELECT stock FROM menu_items WHERE id = ?', [item.menuItemId]))[0].stock;
}

const submit = (table, items, requestId = randomUUID()) =>
  api('/orders', { tableCode: table.tableCode, sessionToken: table.sessionToken, requestId, items });
const transition = (id, status, expectedStatus) =>
  api('/orders/' + id + '/status', { status, expectedStatus }, 'PATCH',
    status === 'PREPARING' || status === 'READY' ? kitchenToken : cashierToken);
const cancel = (id, expected = 'PENDING') => transition(id, 'CANCELLED', expected);
const clear = table => api('/pos/tables/' + table.id + '/clear', { sessionToken: table.sessionToken }, 'POST', cashierToken);
const session = table => api('/tables/' + table.tableCode + '/session?token=' + table.sessionToken);

async function serve(id) {
  for (const status of ['PREPARING', 'READY', 'SERVED']) {
    assert.equal((await transition(id, status)).status, 200);
  }
}

async function bill(table) {
  const { data } = await api('/pos/tables', undefined, 'GET', cashierToken);
  const row = data.tables.find(t => t.id === table.id);
  return {
    orderIds: row.orders.map(o => o.id),
    sessionToken: row.session_token,
    expectedTotal: row.unpaid_total,
    amountPaid: row.unpaid_total,
    method: 'CARD',
  };
}

const pay = (t, receipt) => api('/pos/tables/' + t.id + '/checkout', receipt, 'POST', cashierToken);
const statuses = replies => replies.map(r => r.status).sort();
const payments = t => sql(
  'SELECT p.* FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.table_id = ?', [t.id]
);

test('用標頭取得桌次時不快取，拒絕錯桌，仍接受舊版連結', async () => {
  const table = await openTable();
  const other = await openTable();
  const endpoint = base + '/api/tables/' + table.tableCode + '/session';
  const result = await fetch(endpoint, { headers: { 'X-Table-Session': table.sessionToken } });
  assert.equal(result.status, 200);
  assert.match(result.headers.get('cache-control'), /no-store/);
  assert.equal((await result.json()).table.tableCode, table.tableCode);
  const wrong = await fetch(endpoint + '?token=' + table.sessionToken, {
    headers: { 'X-Table-Session': other.sessionToken },
  });
  assert.equal(wrong.status, 403);
  assert.equal((await session(table)).status, 200);
});

test('同一請求並行重送只建立一次，重試回傳原單，主動加點可再次成立', async () => {
  const table = await openTable();
  const item = await menuItem(2);
  const key = randomUUID();
  const replies = await Promise.all(Array.from({ length: 6 }, () => submit(table, [item], key)));
  assert.deepEqual(statuses(replies), [200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(replies.map(r => r.data.order.id)).size, 1);
  assert.equal(await stock(item), 1);
  assert.equal((await submit(table, [{ ...item, quantity: 2 }], key)).status, 409);
  assert.equal((await submit(table, [item])).status, 201);
  assert.equal((await session(table)).data.orders.length, 2);
  assert.equal(await stock(item), 0);
  assert.equal((await submit(table, [item], key)).status, 200);
});

test('兩桌同搶最後一份，只扣一次且失敗方沒有留下訂單', async () => {
  const a = await openTable();
  const b = await openTable();
  const item = await menuItem(1);
  const result = await Promise.all([submit(a, [item]), submit(b, [item])]);
  assert.deepEqual(statuses(result), [201, 409]);
  assert.equal(await stock(item), 0);
  const loser = result[0].status === 409 ? a : b;
  assert.equal((await session(loser)).data.orders.length, 0);
  assert.equal((await session(loser)).data.table.status, 'AVAILABLE');
});

test('同桌多人同時送出不同品項，失敗的多品項訂單完全回滾', async () => {
  const table = await openTable();
  const a = await menuItem(5);
  const b = await menuItem(1);
  assert.equal((await submit(table, [a, b, b])).status, 409);
  assert.equal(await stock(a), 5);
  assert.equal(await stock(b), 1);
  const responses = await Promise.all([submit(table, [a]), submit(table, [b])]);
  assert.deepEqual(statuses(responses), [201, 201]);
  assert.equal((await bill(table)).expectedTotal, 240);
});

test('取消待接單整筆回補重複品項，只回補一次，不回補原本不限量的餐點', async () => {
  const table = await openTable();
  const a = await menuItem(4);
  const b = await menuItem(null);
  const { data } = await submit(table, [a, { ...a, quantity: 2 }, b]);
  assert.equal(await stock(a), 1);
  assert.equal(await stock(b), null);
  await sql('UPDATE menu_items SET stock=5 WHERE id=?', [b.menuItemId]);
  const id = data.order.id;
  assert.deepEqual(statuses(await Promise.all([cancel(id), cancel(id)])), [200, 409]);
  assert.equal(await stock(a), 4);
  assert.equal(await stock(b), 5);
  const [order] = (await session(table)).data.orders;
  assert.equal(order.status, 'CANCELLED');
  assert.ok(order.items.every(item => item.status === 'CANCELLED'));
  assert.equal((await bill(table)).orderIds.length, 0);
  assert.equal((await clear(table)).status, 200);
});

test('接單與取消同時操作只有一人成功，開始製作後取消不回補', async () => {
  const table = await openTable();
  const item = await menuItem(2);
  const id = (await submit(table, [item])).data.order.id;
  const results = await Promise.all([transition(id, 'PREPARING'), cancel(id)]);
  assert.deepEqual(statuses(results), [200, 409]);
  assert.equal(await stock(item), results[0].status === 200 ? 1 : 2);
  const newId = (await submit(table, [item])).data.order.id;
  await transition(newId, 'PREPARING');
  assert.equal((await cancel(newId)).status, 409);
  const remaining = await stock(item);
  assert.equal((await cancel(newId, 'PREPARING')).status, 200);
  assert.equal(await stock(item), remaining);
});

test('禁止跳過製程及提早結帳，尚有未上菜的單時整桌保留', async () => {
  const table = await openTable();
  const item = await menuItem(null);
  const first = (await submit(table, [item])).data.order;
  await serve(first.id);
  const second = (await submit(table, [item])).data.order;
  assert.equal((await transition(second.id, 'SERVED')).status, 409);
  const original = await bill(table);
  for (const status of ['PENDING', 'PREPARING', 'READY']) {
    if (status !== 'PENDING') {
      assert.equal((await transition(second.id, status)).status, 200);
    }
    assert.equal((await pay(table, original)).status, 409);
    assert.equal((await payments(table)).length, 0);
    const active = (await api('/orders/active', undefined, 'GET', kitchenToken)).data.orders.find(o => o.id === second.id);
    assert.equal(active.status, status);
    assert.equal(active.items[0].status, status);
  }
  assert.equal((await clear(table)).status, 409);
  assert.equal((await cancel(second.id, 'READY')).status, 409);
  assert.equal((await transition(second.id, 'SERVED')).status, 200);
  assert.equal((await pay(table, original)).status, 200);
  assert.equal((await transition(first.id, 'PREPARING')).status, 409);
});

test('舊帳單不會誤收加點，核對桌次、每張訂單、預期金額和實收金額', async () => {
  const table = await openTable();
  const first = (await submit(table, [await menuItem(null)])).data.order;
  await serve(first.id);
  const old = await bill(table);
  const second = (await submit(table, [await menuItem(null, 90)])).data.order;
  await serve(second.id);
  const latest = await bill(table);
  assert.equal(old.expectedTotal, 120);
  assert.equal(latest.expectedTotal, 210);
  for (const wrong of [old, { ...old, method: 'CASH', amountPaid: 500 },
    { ...latest, sessionToken: 'old' }, { ...latest, orderIds: [first.id, first.id] },
    { ...latest, expectedTotal: 120 }, { ...latest, amountPaid: 120 }]) {
    assert.equal((await pay(table, wrong)).status, 409);
  }
  assert.equal((await pay(table, { ...latest, method: 'CASH', amountPaid: 100 })).status, 400);
  assert.equal((await pay(table, { method: 'CARD', amountPaid: 210 })).status, 400);
  assert.equal((await payments(table)).length, 0);
  assert.equal((await pay(table, latest)).status, 200);
});

test('兩個收銀端同時合併結帳，只能收一次，找零正確，清桌後拒絕舊請求', async () => {
  const table = await openTable();
  const item = await menuItem(4, 10.15);
  for (let n = 0; n < 2; n++) {
    await serve((await submit(table, [item])).data.order.id);
  }
  const cash = { ...await bill(table), method: 'CASH', amountPaid: 50 };
  assert.equal(cash.expectedTotal, 20.30);
  const report = async () => (await api('/admin/analytics', undefined, 'GET', adminToken)).data.kpi;
  const beforePayment = await report();
  const results = await Promise.all([pay(table, cash), pay(table, cash)]);
  assert.deepEqual(statuses(results), [200, 409]);
  assert.equal(results.find(r => r.status === 200).data.receipt.changeGiven, 29.70);
  const rows = await payments(table);
  assert.equal(rows.length, 2);
  const afterPayment = await report();
  assert.equal(afterPayment.paidOrderCount - beforePayment.paidOrderCount, 2);
  assert.equal(Math.round((afterPayment.totalRevenue - beforePayment.totalRevenue) * 100), 2030);
  assert.equal(afterPayment.totalItemsSold - beforePayment.totalItemsSold, 2);
  assert.equal(rows.reduce((sum, row) => sum + Math.round(Number(row.amount_paid) * 100), 0), 5000);
  assert.equal(rows.reduce((sum, row) => sum + Math.round(Number(row.change_given) * 100), 0), 2970);
  for (const row of rows) {
    assert.equal(Math.round((row.amount_paid - row.change_given) * 100), 1015);
  }
  assert.equal((await session(table)).data.table.status, 'NEEDS_CLEANING');
  assert.equal((await submit(table, [item])).status, 409);
  assert.equal(await stock(item), 2);
  const cleared = await Promise.all([clear(table), clear(table)]);
  assert.deepEqual(statuses(cleared), [200, 409]);
  assert.equal((await session(table)).status, 403);
  assert.equal((await submit(table, [item])).status, 403);
  const current = { ...table, sessionToken: cleared.find(r => r.status === 200).data.newSessionToken };
  const newOrder = (await submit(current, [item])).data.order;
  await serve(newOrder.id);
  assert.equal((await pay(table, cash)).status, 409);
  assert.equal((await payments(table)).length, 2);
  assert.equal((await pay(current, { ...await bill(current), method: 'LINE_PAY' })).status, 200);
});

test('實際並行加點與結帳，不會同時成功或漏掉未付訂單', async () => {
  const table = await openTable();
  const item = await menuItem(2);
  const order = (await submit(table, [item])).data.order;
  await serve(order.id);
  const shown = await bill(table);
  const [extra, checkout] = await Promise.all([submit(table, [item]), pay(table, shown)]);
  assert.deepEqual([extra.status, checkout.status], extra.status === 201 ? [201, 409] : [409, 200]);
  const paid = checkout.status === 200;
  assert.equal((await payments(table)).length, paid ? 1 : 0);
  assert.equal((await bill(table)).orderIds.length, paid ? 0 : 2);
  assert.equal(await stock(item), paid ? 1 : 0);
});

test('同桌加點後總額不可超出付款上限，不接受小數超過兩位的金額', async () => {
  const table = await openTable();
  const item = await menuItem(2, 99_999_999.99);
  const order = (await submit(table, [item])).data.order;
  assert.equal((await submit(table, [item])).status, 400);
  assert.equal(await stock(item), 1);
  await serve(order.id);
  const receipt = await bill(table);
  assert.equal((await pay(table, { ...receipt, amountPaid: 100.001 })).status, 400);
  assert.equal((await pay(table, receipt)).status, 200);
  assert.equal((await payments(table)).length, 1);
});

test('兩人同時用相同庫存調整數量只接受一筆，取消與調庫存並行也不會遺失回補', async () => {
  const table = await openTable();
  const item = await menuItem(null);
  const adjust = (stock, expectedStock) =>
    api('/admin/menu/' + item.menuItemId, { stock, expectedStock }, 'PATCH', adminToken);
  assert.equal((await adjust(4)).status, 400);
  assert.deepEqual(statuses(await Promise.all([adjust(4, null), adjust(5, null)])), [200, 409]);
  const start = await stock(item);
  assert.ok(start === 4 || start === 5);
  const order = (await submit(table, [item])).data.order;
  const [cancelled, adjusted] = await Promise.all([cancel(order.id), adjust(7, start - 1)]);
  assert.equal(cancelled.status, 200);
  assert.ok([200, 409].includes(adjusted.status));
  assert.equal(await stock(item), adjusted.status === 200 ? 8 : start);
});

test('購物車調價需重確認，庫存不可覆蓋同時發生的扣減，零元單可結清', async () => {
  const table = await openTable();
  const item = await menuItem(2);
  const patch = body => api('/admin/menu/' + item.menuItemId, body, 'PATCH', adminToken);
  assert.equal((await patch({ price: null })).status, 400);
  assert.equal((await patch({ price: 0 })).status, 200);
  assert.equal((await submit(table, [item])).status, 409);
  assert.equal(await stock(item), 2);
  const free = (await submit(table, [{ ...item, expectedUnitPrice: 0 }])).data.order;
  assert.equal((await patch({ stock: 9, expectedStock: 2 })).status, 409);
  assert.equal(await stock(item), 1);
  assert.equal((await clear(table)).status, 409);
  await serve(free.id);
  const zero = await bill(table);
  assert.equal(zero.expectedTotal, 0);
  assert.equal((await pay(table, { ...zero, method: 'CASH' })).status, 200);
  assert.equal((await clear(table)).status, 200);
});

test('清桌與同桌重新點餐同時送出，不能讓新單留在舊桌次', async () => {
  const table = await openTable();
  const item = await menuItem(1);
  const first = (await submit(table, [item])).data.order;
  assert.equal((await cancel(first.id)).status, 200);
  const [reset, again] = await Promise.all([clear(table), submit(table, [item])]);
  assert.deepEqual([reset.status, again.status], reset.status === 200 ? [200, 403] : [409, 201]);
  const open = await sql("SELECT id FROM orders WHERE table_id = ? AND status = 'PENDING'", [table.id]);
  assert.deepEqual((await bill(table)).orderIds, open.map(o => o.id));
  assert.equal(open.length, reset.status === 200 ? 0 : 1);
  assert.equal(await stock(item), reset.status === 200 ? 1 : 0);
});

test('廚房和收銀加入即時通知後補抓斷線期間的新單，兩端都收到狀態更新', async t => {
  const table = await openTable();
  const item = await menuItem(2);
  async function subscribe(room) {
    const client = connect(base, { auth: { token: room === 'kitchen' ? kitchenToken : cashierToken }, transports: ['websocket'], forceNew: true, reconnection: false });
    t.after(() => client.disconnect());
    await once(client, 'connect', { signal: AbortSignal.timeout(5000) });
    assert.equal(await client.timeout(3000).emitWithAck('join_room', room), true);
    return client;
  }
  const kitchen = await subscribe('kitchen');
  const pos = await subscribe('pos');
  const waitFor = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(5000) });
  const incoming = Promise.all([waitFor(kitchen, 'new_order'), waitFor(pos, 'new_order')]);
  const first = (await submit(table, [item])).data.order;
  assert.deepEqual((await incoming).map(([o]) => o.id), [first.id, first.id]);
  kitchen.disconnect();
  const extra = (await submit(table, [item])).data.order;
  const reconnected = await subscribe('kitchen');
  const active = (await api('/orders/active', undefined, 'GET', kitchenToken)).data.orders.filter(o => o.table_id === table.id);
  assert.deepEqual(active.map(o => o.id), [first.id, extra.id]);
  assert.deepEqual((await bill(table)).orderIds, [first.id, extra.id]);
  const changed = Promise.all([waitFor(reconnected, 'order_status_updated'), waitFor(pos, 'order_status_updated')]);
  assert.equal((await cancel(extra.id)).status, 200);
  for (const [event] of await changed) {
    assert.equal(event.orderId, extra.id);
    assert.equal(event.status, 'CANCELLED');
  }
  assert.deepEqual((await bill(table)).orderIds, [first.id]);
  assert.equal(await stock(item), 1);
});

test('同桌即時通知、重試不重播、清桌後舊連線收不到下一桌訂單', async t => {
  const table = await openTable();
  const item = await menuItem(null);
  async function join(details) {
    const client = connect(base, { auth: details, transports: ['websocket'], forceNew: true, reconnection: false });
    t.after(() => client.disconnect());
    await once(client, 'connect', { signal: AbortSignal.timeout(5000) });
    assert.equal(await client.timeout(3000).emitWithAck('join_table', details), true);
    return client;
  }
  const guest = await join(table);
  const received = [];
  guest.on('order_created', o => received.push(o.id));
  const key = randomUUID();
  const created = once(guest, 'order_created', { signal: AbortSignal.timeout(5000) });
  const order = (await submit(table, [item], key)).data.order;
  assert.equal((await created)[0].id, order.id);
  await submit(table, [item], key);
  const changed = once(guest, 'order_status_updated', { signal: AbortSignal.timeout(5000) });
  await cancel(order.id);
  assert.equal((await changed)[0].status, 'CANCELLED');
  const reset = once(guest, 'session_reset', { signal: AbortSignal.timeout(5000) });
  const disconnected = once(guest, 'disconnect', { signal: AbortSignal.timeout(5000) });
  const cleared = await clear(table);
  await reset;
  await disconnected;
  assert.equal(guest.connected, false);
  await expectSocketDenied(t, table);
  const next = { ...table, sessionToken: cleared.data.newSessionToken };
  const newcomer = await join(next);
  const nextEvent = once(newcomer, 'order_created', { signal: AbortSignal.timeout(5000) });
  const { data } = await submit(next, [item]);
  assert.equal((await nextEvent)[0].id, data.order.id);
  assert.deepEqual(received, [order.id]);
});

const authSocket = (t, auth, extraHeaders) => {
  const socket = connect(base, { auth, extraHeaders, transports: ['websocket'], forceNew: true, reconnection: false });
  t.after(() => socket.disconnect());
  return socket;
};

async function expectSocketDenied(t, auth) {
  const socket = authSocket(t, auth);
  const [error] = await once(socket, 'connect_error', { signal: AbortSignal.timeout(5000) });
  assert.equal(error.data.status, 401);
  assert.equal(socket.connected, false);
}

test('身分驗證區分未登入與職務不符，公開菜單及持有效桌次的顧客可正常點餐', async () => {
  assert.equal((await api('/auth/login', { username: 'chef', password: 'incorrect' })).status, 401);
  assert.equal((await api('/auth/login', { username: [], password: 42 })).status, 400);
  assert.equal((await api('/menu')).status, 200);
  const table = await openTable();
  const item = await menuItem(3);
  assert.equal((await session({ ...table, sessionToken: 'old' })).status, 403);
  const order = (await submit(table, [item])).data.order;
  for (const [path, allowed] of [
    ['/orders/active', kitchenToken], ['/pos/tables', cashierToken],
    ['/admin/analytics', adminToken], ['/admin/menu', adminToken],
  ]) {
    for (const token of [undefined, 'invalid', kitchenToken, cashierToken, adminToken]) {
      const reply = await api(path, undefined, 'GET', token);
      assert.equal(reply.status, token === allowed ? 200 : !token || token === 'invalid' ? 401 : 403, path);
      if (reply.status !== 200) {
        assert.deepEqual(Object.keys(reply.data), ['message']);
      }
    }
  }
  const path = '/orders/' + order.id + '/status';
  assert.equal((await api(path, { status: 'PREPARING' }, 'PATCH')).status, 401);
  for (const token of [cashierToken, adminToken]) {
    assert.equal((await api(path, { status: 'PREPARING' }, 'PATCH', token)).status, 403);
    assert.equal((await api(path, { status: 'READY' }, 'PATCH', token)).status, 403);
  }
  for (const token of [kitchenToken, adminToken]) {
    assert.equal((await api(path, { status: 'CANCELLED', expectedStatus: 'PENDING' }, 'PATCH', token)).status, 403);
  }
  assert.equal(await stock(item), 2);
  assert.equal((await transition(order.id, 'PREPARING')).status, 200);
  assert.equal((await transition(order.id, 'READY')).status, 200);
  assert.equal((await api(path, { status: 'SERVED' }, 'PATCH', kitchenToken)).status, 403);
  assert.equal((await transition(order.id, 'SERVED')).status, 200);
  const shown = await bill(table);
  for (const token of [undefined, kitchenToken, adminToken]) {
    assert.equal((await api('/pos/tables/' + table.id + '/checkout', shown, 'POST', token)).status, token ? 403 : 401);
  }
  assert.equal((await payments(table)).length, 0);
  assert.equal((await pay(table, shown)).status, 200);
  for (const token of [undefined, kitchenToken, adminToken]) {
    assert.equal((await api('/pos/tables/' + table.id + '/clear', table, 'POST', token)).status, token ? 403 : 401);
  }
  for (const token of [undefined, kitchenToken, cashierToken]) {
    assert.equal((await api('/admin/menu/' + item.menuItemId, { stock: 7, expectedStock: 2 }, 'PATCH', token)).status, token ? 403 : 401);
    assert.equal((await api('/admin/menu', { categoryId: 1, name: 'Forbidden', price: 10 }, 'POST', token)).status, token ? 403 : 401);
    const csv = await fetch(base + '/api/admin/analytics/export', {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    assert.equal(csv.status, token ? 403 : 401);
  }
  assert.equal(await stock(item), 2);
  assert.equal((await clear(table)).status, 200);
});

test('合併收款以實際登入的收銀員為準，收據、資料庫、老闆報表與 CSV 一致', async () => {
  const table = await openTable();
  const item = await menuItem(2, 45);
  const orders = [];
  for (let i = 0; i < 2; i++) {
    const order = (await submit(table, [item])).data.order;
    await serve(order.id);
    orders.push(order.order_no);
  }
  const current = (await api('/auth/me', undefined, 'GET', cashierToken)).data.user;
  const result = await pay(table, { ...await bill(table), cashierId: 1, cashier_id: 1 });
  assert.equal(result.status, 200);
  assert.equal(result.data.receipt.cashier.id, current.id);
  assert.equal(result.data.receipt.cashier.displayName, current.displayName);
  assert.deepEqual((await payments(table)).map(p => p.cashier_id), [current.id, current.id]);
  const report = (await api('/admin/analytics', undefined, 'GET', adminToken)).data;
  const aggregate = report.cashiers.find(row => row.id === current.id);
  assert.equal(aggregate.username, current.username);
  assert.ok(aggregate.orderCount >= 2 && aggregate.revenue >= 90);
  const response = await fetch(base + '/api/admin/analytics/export', {
    headers: { Authorization: 'Bearer ' + adminToken },
  });
  const lines = (await response.text()).split('\r\n');
  for (const order of orders) {
    assert.ok(lines.some(line => line.includes(order) && line.includes(',' + current.username + ',' + current.displayName + ',')));
  }
});

test('兩名收銀員競爭同桌結帳，所有明細歸屬成功者，未登錄的舊帳保留原狀', async () => {
  const table = await openTable();
  const item = await menuItem(2, 60);
  await sql(`INSERT INTO users (username, password_hash, display_name, role)
    SELECT 'cashier-b', password_hash, '晚班外場', role FROM users WHERE username = 'cashier'`);
  const tokens = [cashierToken, await loginAs('cashier-b')];
  const actors = await Promise.all(tokens.map(async token => (await api('/auth/me', undefined, 'GET', token)).data.user));
  assert.notEqual(actors[0].id, actors[1].id);
  for (let i = 0; i < 2; i++) {
    await serve((await submit(table, [item])).data.order.id);
  }
  const shown = await bill(table);
  const replies = await Promise.all(tokens.map(token =>
    api('/pos/tables/' + table.id + '/checkout', shown, 'POST', token)
  ));
  assert.deepEqual(statuses(replies), [200, 409]);
  const winner = replies.findIndex(r => r.status === 200);
  assert.equal(replies[winner].data.receipt.cashier.id, actors[winner].id);
  const rows = await payments(table);
  assert.deepEqual(rows.map(p => p.cashier_id), [actors[winner].id, actors[winner].id]);

  // 模擬升級前未記錄收銀員的付款，不可歸到當前的收銀員或老闆帳號。
  await sql('UPDATE payments SET cashier_id = NULL WHERE id = ?', [rows[0].id]);
  const report = (await api('/admin/analytics', undefined, 'GET', adminToken)).data;
  const legacy = report.cashiers.find(row => row.id === null);
  assert.deepEqual(legacy, { id: null, username: null, displayName: null, orderCount: 1, revenue: 60 });
  assert.equal(report.cashiers.reduce((n, row) => n + row.orderCount, 0), report.kpi.paidOrderCount);
});

test('Socket.IO 在連線時驗證員工和顧客，拒絕跨職務、跨桌訂閱', async t => {
  const table = await openTable();
  const other = await openTable();
  for (const auth of [{}, { role: 'CASHIER' }, { token: 'invalid' }, { token: kitchenToken, role: 'CASHIER' },
    { ...table, sessionToken: 'invalid' }]) {
    await expectSocketDenied(t, auth);
  }
  for (const [auth, room] of [[{ token: kitchenToken }, 'kitchen'], [{ token: cashierToken }, 'pos'],
    [{ token: adminToken }, null], [table, null]]) {
    const socket = authSocket(t, auth);
    await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
    for (const target of ['pos', 'kitchen', 'admin', 'reports', 'table:' + table.id]) {
      assert.equal(await socket.timeout(2000).emitWithAck('join_room', target), room === target);
    }
    assert.equal(await socket.timeout(2000).emitWithAck('join_table', table), auth === table);
    assert.equal(await socket.timeout(2000).emitWithAck('join_table', other), false);
  }
});

test('只有成功收款才通知老闆重新查詢報表，重抓後營收只增加一次', async t => {
  const table = await openTable();
  const order = (await submit(table, [await menuItem(null, 25.35)])).data.order;
  const owner = authSocket(t, { token: adminToken });
  await once(owner, 'connect', { signal: AbortSignal.timeout(5000) });
  const report = async () => (await api('/admin/analytics', undefined, 'GET', adminToken)).data;
  const before = await report();
  let refreshes = 0;
  owner.on('report_updated', () => {
    refreshes++;
  });
  const shown = await bill(table);
  assert.equal((await pay(table, shown)).status, 409);
  await serve(order.id);
  const updated = once(owner, 'report_updated', { signal: AbortSignal.timeout(5000) });
  assert.equal((await pay(table, shown)).status, 200);
  await updated;
  const after = await report();
  assert.notEqual(after.snapshot, before.snapshot);
  assert.equal(after.kpi.paidOrderCount - before.kpi.paidOrderCount, 1);
  assert.equal(Math.round((after.kpi.totalRevenue - before.kpi.totalRevenue) * 100), 2535);
  assert.equal(refreshes, 1);
});

test('結帳等候桌鎖期間登出，放行後不可用舊登入入帳', async () => {
  const table = await openTable();
  const item = await menuItem(1);
  await serve((await submit(table, [item])).data.order.id);
  const shown = await bill(table);
  const token = await loginAs('cashier');
  const blocker = await pool.getConnection();
  let pending;
  try {
    await blocker.beginTransaction();
    await blocker.query('SELECT id FROM dining_tables WHERE id = ? FOR UPDATE', [table.id]);
    pending = api('/pos/tables/' + table.id + '/checkout', shown, 'POST', token);
    // 只檢查本測試容器中同一個資料庫帳號的查詢，確定已通過 HTTP 驗證並開始等候桌鎖。
    const deadline = Date.now() + 4000;
    while (true) {
      const active = await sql('SHOW FULL PROCESSLIST');
      if (active.some(row => row.Info?.includes('FROM dining_tables WHERE id = ' + table.id + ' FOR UPDATE'))) {
        break;
      }
      assert.ok(Date.now() < deadline, '結帳未進入等候桌鎖狀態');
      await delay(20);
    }
    const logout = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    assert.equal(logout.status, 204);
  } finally {
    await blocker.rollback();
    blocker.release();
  }
  assert.equal((await pending).status, 401);
  assert.equal((await payments(table)).length, 0);
  assert.equal((await session(table)).data.orders[0].status, 'SERVED');
  assert.equal((await pay(table, shown)).status, 200);
});

test('登出立即撤銷 API 和現有 Socket，不影響同帳號其他登入，過期登入不可重用', async t => {
  const token = await loginAs('cashier');
  const socket = authSocket(t, { token });
  await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  assert.equal(await socket.timeout(2000).emitWithAck('join_room', 'pos'), true);
  const closed = once(socket, 'disconnect', { signal: AbortSignal.timeout(5000) });
  const reply = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  assert.equal(reply.status, 204);
  await closed;
  assert.equal((await api('/auth/me', undefined, 'GET', token)).status, 401);
  await expectSocketDenied(t, { token });
  assert.equal((await api('/auth/me', undefined, 'GET', cashierToken)).status, 200);
  const expired = await loginAs('chef');
  const me = await api('/auth/me', undefined, 'GET', expired);
  await sql('UPDATE staff_sessions SET expires_at = NOW() - INTERVAL 1 SECOND WHERE id = ?', [me.data.sessionId]);
  assert.equal((await api('/orders/active', undefined, 'GET', expired)).status, 401);
  await expectSocketDenied(t, { token: expired });
});

test('在職員工遭停用或改職，舊登入無權讀取或接收新單', async t => {
  const table = await openTable();
  const item = await menuItem(1);
  await sql(`INSERT INTO users (username, password_hash, display_name, role)
     SELECT 'temp-staff', password_hash, '臨時員工', role FROM users WHERE username = 'chef'`);
  const token = await loginAs('temp-staff');
  const socket = authSocket(t, { token });
  await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  assert.equal(await socket.timeout(2000).emitWithAck('join_room', 'kitchen'), true);
  const received = [];
  socket.on('new_order', data => received.push(data));
  await sql("UPDATE users SET is_active = 0 WHERE username = 'temp-staff'");
  assert.equal((await api('/auth/login', { username: 'temp-staff', password: '123456' })).status, 401);
  assert.equal((await api('/orders/active', undefined, 'GET', token)).status, 401);
  await expectSocketDenied(t, { token });
  const closed = once(socket, 'disconnect', { signal: AbortSignal.timeout(5000) });
  await submit(table, [item]);
  await closed;
  assert.deepEqual(received, []);
  await sql("UPDATE users SET is_active = 1, role = 'CASHIER' WHERE username = 'temp-staff'");
  assert.equal((await api('/pos/tables', undefined, 'GET', token)).status, 401);
  await expectSocketDenied(t, { token });
});

test('瀏覽器同時登入兩個職務，Cookie 分開，換班後舊工作台不能用新身分結帳', async t => {
  const login = (username, portal, cookie = '') => fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Staff-Role': portal, cookie },
    body: JSON.stringify({ username, password: '123456' }),
  });
  assert.equal((await login('chef', 'CASHIER')).status, 403);
  const chef = await login('chef', 'KITCHEN');
  const cashier = await login('cashier', 'CASHIER');
  const kitchenCookie = chef.headers.get('set-cookie').split(';')[0];
  const cashierCookie = cashier.headers.get('set-cookie').split(';')[0];
  const cookie = kitchenCookie + '; ' + cashierCookie;
  assert.match(chef.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(chef.headers.get('set-cookie'), /SameSite=Strict/i);
  assert.equal((await chef.json()).token, undefined);
  const sessionId = (await cashier.json()).sessionId;
  const get = (role, path, currentCookie = cookie, headers = {}) => fetch(base + '/api' + path, {
    headers: { 'X-Staff-Role': role, cookie: currentCookie, ...headers },
  });
  assert.equal((await get('KITCHEN', '/orders/active')).status, 200);
  assert.equal((await get('KITCHEN', '/pos/tables')).status, 403);
  assert.equal((await get('CASHIER', '/pos/tables', kitchenCookie)).status, 401);
  assert.equal((await get('CASHIER', '/pos/tables', cookie, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await get('CASHIER', '/pos/tables')).status, 200);
  const socket = authSocket(t, { role: 'CASHIER', sessionId }, { Cookie: cookie });
  await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  assert.equal(await socket.timeout(2000).emitWithAck('join_room', 'pos'), true);
  const disconnected = once(socket, 'disconnect', { signal: AbortSignal.timeout(5000) });
  const newLogin = await login('cashier', 'CASHIER', cookie);
  const replacement = newLogin.headers.get('set-cookie').split(';')[0];
  await disconnected;
  assert.equal((await get('CASHIER', '/pos/tables', cookie)).status, 401);
  assert.equal((await get('CASHIER', '/pos/tables', replacement, { 'X-Staff-Session': sessionId })).status, 401);
  assert.equal((await get('KITCHEN', '/orders/active')).status, 200);
  assert.equal((await get('CASHIER', '/pos/tables', replacement)).status, 200);
});
