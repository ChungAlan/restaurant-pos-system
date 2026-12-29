import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { api, base, loginAs, startServer } from './environment.mjs';

let boss, chef, cashier;
// 使用指定時區的隔離資料庫並登入工作台。
before(async () => {
  // 與 Linux CI 相同，刻意讓 API 主機和 MySQL 分處 UTC 與台灣時區。
  process.env.TZ = 'Etc/UTC';
  await startServer();
  [boss, chef, cashier] = await Promise.all(['boss', 'chef', 'cashier'].map(loginAs));
});

/**
 * 取得指定工作台的回應和狀態碼。
 * @param path API 路徑
 * @param token 登入憑證
 */
const get = (path, token) => api(path, undefined, 'GET', token);
/**
 * 以員工身分提交部分欄位更新。
 * @param path 目標路徑
 * @param body 要異動的狀態
 * @param token 操作員登入憑證
 */
const patch = (path, body, token) => api(path, body, 'PATCH', token);
/**
 * 讀取廚房目前應處理的訂單。
 * @param station 可選的站別代號
 */
const board = async station => (await get('/orders/active' + (station ? '?station=' + station : ''), chef)).data.orders;
/** 以收銀身分取得所有桌況。 */
const tables = async () => (await get('/pos/tables', cashier)).data.tables;
/**
 * 從外場快照取得指定桌次。
 * @param code 要查找的桌號
 */
const desk = async code => (await tables()).find(/* 依桌號比對目前桌次 */ t => t.table_code === code);
/**
 * 送出一筆獨立測試訂單。
 * @param table 指定桌次
 * @param items 待測餐點清單
 */
const place = (table, items) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(),
});
/**
 * 建立期望價格可控的訂單明細。
 * @param menuItemId 餐點編號
 * @param expectedUnitPrice 預期單價，單位為元
 * @param quantity 餐點份數
 */
const dish = (menuItemId, expectedUnitPrice, quantity = 1) => ({ menuItemId, expectedUnitPrice, quantity });
/**
 * 變更整張訂單的進度。
 * @param id 訂單編號
 * @param expectedStatus 預期原狀態
 * @param status 目標狀態
 * @param role 指定員工憑證
 * @param extra 取消時的額外核對欄位
 */
const orderStatus = (id, expectedStatus, status, role = cashier, extra = {}) =>
  patch('/orders/' + id + '/status', { status, expectedStatus, ...extra }, role);

// 廚房有接單權限，但小數格式不能指向另一張有效訂單。
test('小數格式的訂單編號不能讓待接單餐點開始製作', async () => {
  const { order } = (await place(await desk('B2'), [dish(4, 120)])).data; // 用來驗證錯誤編號的待接訂單。
  assert.equal((await orderStatus(order.id + '.0', 'PENDING', 'PREPARING', chef)).status, 400);
  // 重新讀取工作站，確認拒絕後仍未開工。
  const ticket = (await board('FRY')).find(/* 按原編號核對訂單 */ row => row.id === order.id);
  assert.equal(ticket.status, 'PENDING');
  assert.equal((await orderStatus(order.id, 'PENDING', 'CANCELLED')).status, 200);
});

// 檢查伺服器與資料庫時區不同時的計時。
test('UTC 主機讀取台灣 MySQL，廚房新單計時與實際送單時間一致', async () => {
  const { order } = (await place(await desk('A1'), [dish(4, 120)])).data; // 剛送出用來比對時間的訂單。
  try {
    // 在炸物站讀回的同一張單據。
    const ticket = (await board('FRY')).find(/* 用訂單編號對照看板 */ row => row.id === order.id);
    assert.equal(ticket.created_at, order.created_at);
    // 看板建立時間與測試主機時間的差距，單位為秒。
    const skew = Math.round((Date.parse(ticket.created_at) - Date.now()) / 1000);
    assert.ok(Math.abs(skew) < 60, `新訂單建立時間與實際送單相差 ${skew} 秒`);
  } finally {
    assert.equal((await orderStatus(order.id, 'PENDING', 'CANCELLED')).status, 200);
  }
});

// 核對站別分派與下單快照。
test('老闆分配工作站，廚房只收到該站品項，後續改站不更動製作中的單', async () => {
  const { items } = (await get('/admin/menu', boss)).data; // 用來核對各餐點原始工作站的後台資料。
  assert.deepEqual(items.map(/* 擷取各品項目前的站別 */ item => item.station), ['HOT', 'HOT', 'FRY', 'FRY', 'DRINK', 'DRINK']);
  assert.equal((await patch('/admin/menu/5', { station: 'X' }, boss)).status, 400);
  assert.equal((await get('/orders/active?station=wrong', chef)).status, 400);
  // 一次送出多個站別品項的結果。
  const response = await place(await desk('A1'), [dish(1, 280), dish(4, 120), dish(5, 90)]);
  const { order } = response.data; // 需要由多站分工的訂單。
  assert.deepEqual(order.items.map(/* 核對下單時保存的站別 */ line => line.station), ['HOT', 'FRY', 'DRINK']);
  assert.equal((await patch('/admin/menu/5', { station: 'HOT' }, boss)).status, 200);
  // 依序核對各明細所屬站別。
  for (const [i, station] of ['HOT', 'FRY', 'DRINK'].entries()) {
    const rows = await board(station); // 目前工作站收到的單據。
    // 此站對應的分單內容。
    const found = rows.find(/* 按訂單編號查找分單 */ o => o.id === order.id);
    assert.deepEqual(found.items.map(/* 擷取本站收到的明細編號 */ line => line.id), [order.items[i].id]);
  }
  // 改站後在同桌追加的訂單，用來檢查明細歸屬。
  const extra = (await place(await desk('A1'), [dish(5, 90)])).data.order;
  assert.equal(extra.items[0].station, 'HOT');
  assert.ok(!(await board('DRINK')).some(/* 確認其他訂單是否仍在看板 */ o => o.id === extra.id));
  // 錯配訂單和明細的狀態更新路徑。
  const mismatched = '/orders/' + extra.id + '/items/' + order.items[0].id + '/status';
  // 嘗試把待接單品項改為製作中的資料。
  const change = { status: 'PREPARING', expectedStatus: 'PENDING' };
  assert.equal((await patch(mismatched, change)).status, 401);
  assert.equal((await patch(mismatched, change, chef)).status, 409);
  assert.equal((await patch('/admin/menu/5', { station: 'DRINK' }, boss)).status, 200);
  // 逐一驗證不同訂單的明細編號。
  for (const { id } of [order, extra]) {
    assert.equal((await orderStatus(id, 'PENDING', 'CANCELLED')).status, 200);
  }
});

/**
 * 模擬只處理單一品項。
 * @param order 原始訂單
 * @param i 要操作的明細索引
 * @param from 預期原進度
 * @param to 下一個進度
 * @param token 指定操作者的登入憑證
 */
const advance = (order, i, from, to, token = chef) =>
  patch(`/orders/${order.id}/items/${order.items[i].id}/status`, { status: to, expectedStatus: from }, token);
/**
 * 讓廚房接手指定品項。
 * @param order 目前訂單
 * @param i 品項索引
 */
const start = (order, i) => advance(order, i, 'PENDING', 'PREPARING');
/**
 * 讓廚房回報指定餐點已備妥。
 * @param order 目前訂單
 * @param i 品項索引
 */
const finish = (order, i) => advance(order, i, 'PREPARING', 'READY');

// 測試跨站並行、時間紀錄與上菜限制。
test('逐項開工及完成有時間紀錄，同品項只能接一次，跨站並行直到整單備齊才能上菜', async () => {
  const table = await desk('A1'); // 多人並行製作的測試桌次。
  // 本輪要逐項完成的訂單。
  const { order } = (await place(table, [dish(1, 280), dish(4, 120), dish(5, 90)])).data;
  /** 重讀本單各行的最新製作狀態。 */
  const current = async () => (await board()).find(/* 只查本次操作的單據 */ o => o.id === order.id);
  // 依次測試沒有操作權限的身分。
  for (const role of [cashier, boss]) {
    assert.equal((await advance(order, 0, 'PENDING', 'PREPARING', role)).status, 403);
  }
  assert.equal((await finish(order, 0)).status, 409);
  assert.equal((await advance(order, 0, 'PENDING', 'READY')).status, 409);
  assert.equal((await advance(order, 0, undefined, 'PREPARING')).status, 400);
  const raced = await Promise.all([start(order, 0), start(order, 0)]); // 兩位內場人員搶接同一行的結果。
  assert.deepEqual(raced.map(/* 比較搶單的成功與衝突回應 */ r => r.status).sort(), [200, 409]);
  assert.equal((await orderStatus(order.id, 'PREPARING', 'READY', chef)).status, 409);
  assert.equal((await finish(order, 0)).data.status, 'PREPARING');
  const partial = await current(); // 第一個品項開工後的全單狀態。
  assert.deepEqual(partial.items.map(/* 對照每個品項的製作進度 */ i => i.status), ['READY', 'PENDING', 'PENDING']);
  assert.equal(partial.items[1].started_at, null);
  assert.equal((await orderStatus(order.id, 'PREPARING', 'SERVED')).status, 409);
  const starts = await Promise.all([start(order, 1), start(order, 2)]); // 跨工作站同時開工的回應。
  assert.ok(starts.every(/* 確認所有站別都成功開工 */ r => r.status === 200));
  assert.equal((await orderStatus(order.id, 'PREPARING', 'READY', chef)).status, 409);
  const done = await Promise.all([finish(order, 1), finish(order, 2)]); // 各站同時完成製作的回應。
  assert.deepEqual(done.map(/* 比對各次完成後的整單狀態 */ r => r.data.status).sort(), ['PREPARING', 'READY']);
  const complete = await current(); // 全數備齊後的最新進度。
  assert.equal(complete.status, 'READY');
  assert.ok(complete.items.every(/* 驗證備妥時間不早於開始時間 */ i => Date.parse(i.ready_at) >= Date.parse(i.started_at)));
  assert.equal((await orderStatus(order.id, 'READY', 'SERVED')).status, 200);
  assert.equal(await current(), undefined);
  assert.equal((await finish(order, 0)).status, 409);
});

// 驗證取消回補範圍隨開工進度改變。
test('取消部分製作的單只回補未開工數量，收銀確認期間若有人接單須重看明細', async () => {
  /** 查詢取消前後的限量品項庫存。 */
  const stock = async () => (await get('/menu')).data.items.find(/* 查找要核對庫存的餐點 */ item => item.id === 1).stock;
  const before = await stock(); // 取消之前的可售庫存。
  // 同時含未開工與製作中品項的訂單。
  const { order } = (await place(await desk('A1'), [
    { ...dish(1, 280), note: '少鹽' }, dish(1, 280, 2), dish(4, 120),
  ])).data;
  /**
   * 依確認畫面的未開工範圍取消整單。
   * @param expectedPendingIds 預期仍在等待製作的明細編號
   */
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

// 驗證換站後的通知範圍及權限。
test('廚房換站後只收到本站新單，收銀不能訂閱，出餐進度也通知同單各站', async t => {
  // 沿用前端相依套件中的 Socket.IO 用戶端。
  const { io } = createRequire(new URL('../../client/package.json', import.meta.url))('socket.io-client');
  /**
   * 在時限內等候一次即時通知。
   * @param socket 要監聽的連線
   * @param event 預期事件名稱
   */
  const wait = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(5000) });
  /**
   * 建立測試用的員工即時連線並註冊清理。
   * @param token 員工登入憑證
   */
  async function connect(token) {
    // 帶入職員憑證的測試連線。
    const socket = io(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    // 結束測試時中斷連線。
    t.after(() => socket.disconnect());
    await wait(socket, 'connect');
    return socket;
  }
  // 內場與外場的兩條獨立即時連線。
  const [kds, pos] = await Promise.all([connect(chef), connect(cashier)]);
  /**
   * 要求切換工作站並取得訂閱回覆。
   * @param socket 即時連線
   * @param room 目標頻道
   */
  const join = (socket, room) => socket.timeout(3000).emitWithAck('join_room', room);
  assert.equal(await join(pos, 'kitchen:FRY'), false);
  assert.equal(await join(kds, 'kitchen:bad'), false);
  // 逐一核對不同工作站的訂閱權限。
  for (const room of ['kitchen', 'kitchen:DRINK', 'kitchen:FRY']) {
    assert.equal(await join(kds, room), true);
  }
  const received = []; // 本次看板實際收到的新單清單。
  // 保存收到的新單供核對。
  kds.on('new_order', order => received.push(order.id));
  const table = await desk('A1'); // 用來送出不同站別訂單的桌次。
  const coffee = (await place(table, [dish(5, 90)])).data.order; // 只需飲料站處理的訂單。
  const incoming = wait(kds, 'new_order'); // 在送單前開始等待，避免錯過即時通知。
  // 一次包含多站別品項的訂單。
  const mixed = (await place(table, [dish(5, 90), dish(4, 120)])).data.order;
  const [notice] = await incoming; // 應只包含本站餐點的新單事件。
  assert.equal(notice.id, mixed.id);
  assert.deepEqual(notice.items.map(/* 確認通知只含本站明細 */ i => i.station), ['FRY']);
  const changed = wait(kds, 'order_status_updated'); // 其他工作站更新後的進度通知。
  await start(mixed, 0);
  assert.equal((await changed)[0].orderId, mixed.id);
  assert.deepEqual(received, [mixed.id]);
  await orderStatus(coffee.id, 'PENDING', 'CANCELLED');
  await orderStatus(mixed.id, 'PREPARING', 'CANCELLED', cashier, { expectedPendingIds: [mixed.items[1].id] });
});

// 驗證售罄權限及過期版本衝突。
test('廚房可標售完與恢復，不能改價、補庫存或上架，並防止舊狀態覆蓋新版', async () => {
  /** 查詢顧客端指定品項的供應狀態。 */
  const menu = async () => (await get('/menu')).data.items.find(/* 查找指定餐點 */ i => i.id === 1);
  const original = await menu(); // 變更供應狀態前的餐點版本。
  const path = '/kitchen/menu/1/availability'; // 廚房調整第一項餐點供應狀態的路徑。
  const update = { soldOut: true, expectedRevision: original.revision }; // 以原版要求標記售罄的請求。
  assert.equal((await patch(path, update)).status, 401);
  // 逐一確認非廚房角色不能更動供應狀態。
  for (const role of [boss, cashier]) {
    assert.equal((await patch(path, update, role)).status, 403);
  }
  assert.equal((await patch(path, { ...update, stock: 99, price: 1 }, chef)).status, 400);
  assert.equal((await patch(path, { soldOut: true }, chef)).status, 400);
  const table = await desk('A1'); // 模擬售罄前後點餐的桌次。
  const existing = (await place(table, [dish(1, 280)])).data.order; // 售罄前已經成立的訂單。
  // 兩次以相同版本更新供應狀態的結果。
  const race = await Promise.all([patch(path, update, chef), patch(path, update, chef)]);
  assert.deepEqual(race.map(/* 統計同版更新的回應狀態 */ r => r.status).sort(), [200, 409]);
  const sold = await menu(); // 顧客端看到的售罄資料。
  assert.equal(sold.kitchen_sold_out, 1);
  assert.equal(sold.stock, original.stock - 1);
  assert.equal((await place(table, [dish(1, 280)])).status, 409);
  assert.equal((await orderStatus(existing.id, 'PENDING', 'CANCELLED')).status, 200);
  assert.equal((await menu()).kitchen_sold_out, 1);
  assert.equal((await menu()).stock, original.stock);
  assert.equal((await patch(path, { soldOut: false, expectedRevision: sold.revision }, chef)).status, 200);
  assert.equal((await menu()).kitchen_sold_out, 0);
  assert.equal((await patch('/admin/menu/1', { isAvailable: false }, boss)).status, 200);
  // 由管理員查詢的下架品項。
  const hidden = (await get('/admin/menu', boss)).data.items.find(/* 取出後台下架品項 */ i => i.id === 1);
  assert.equal((await patch(path, { soldOut: false, expectedRevision: hidden.revision }, chef)).status, 409);
  assert.equal(await menu(), undefined);
  assert.equal((await patch('/admin/menu/1', { isAvailable: true }, boss)).status, 200);
});
