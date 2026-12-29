import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer, base, pool, api, sql, loginAs } from './environment.mjs';

// 從前端套件載入的 Socket.IO 用戶端。
const { io: connect } = createRequire(new URL('../../client/package.json', import.meta.url))('socket.io-client');
let kitchenToken;
let cashierToken;
let adminToken;
let nextTable = 0;

// 啟動隔離測試環境並登入各工作台。
before(async () => {
  await startServer();
  kitchenToken = await loginAs('chef');
  cashierToken = await loginAs('cashier');
  adminToken = await loginAs('boss');
});

/** 建立一張獨立測試桌和隨機用餐憑證。 */
async function openTable() {
  const tableCode = 'TEST' + ++nextTable; // 為每個案例分配不重複的測試桌號。
  const sessionToken = randomUUID(); // 隔離同桌不同用餐期間的隨機憑證。
  // 新建測試桌的資料庫編號。
  const { insertId: id } = await sql(
    'INSERT INTO dining_tables (table_code, session_token) VALUES (?, ?)', [tableCode, sessionToken]
  );
  return { id, tableCode, sessionToken };
}

/**
 * 新增價格及庫存可控制的測試品項。
 * @param stock 起始庫存份數，null 表示不限量
 * @param price 每份售價，單位為元
 */
async function menuItem(stock, price = 120) {
  // 建立測試品項後取得的編號。
  const { insertId: menuItemId } = await sql(
    "INSERT INTO menu_items (name, category_id, price, stock) VALUES ('Test', 1, ?, ?)", [price, stock]
  );
  return { menuItemId, expectedUnitPrice: price, quantity: 1 };
}

/**
 * 直接查詢交易後的品項庫存。
 * @param item 包含餐點編號的測試品項
 */
async function stock(item) {
  return (await sql('SELECT stock FROM menu_items WHERE id = ?', [item.menuItemId]))[0].stock;
}

/**
 * 模擬掃碼送單，重試時傳入相同的識別碼。
 * @param table 目前桌次及憑證
 * @param items 餐點明細
 * @param requestId 區分重新下單與重試的識別碼
 */
const submit = (table, items, requestId = randomUUID()) =>
  api('/orders', { tableCode: table.tableCode, sessionToken: table.sessionToken, requestId, items });
/**
 * 依目標進度切換相應角色來操作整單。
 * @param id 訂單編號
 * @param status 下一個狀態
 * @param expectedStatus 操作人員預期的原狀態
 */
const transition = (id, status, expectedStatus) =>
  api('/orders/' + id + '/status', { status, expectedStatus }, 'PATCH',
    status === 'PREPARING' || status === 'READY' ? kitchenToken : cashierToken);
/**
 * 以收銀員身分取消指定訂單。
 * @param id 訂單編號
 * @param expected 預期的原始製作狀態
 */
const cancel = (id, expected = 'PENDING') => transition(id, 'CANCELLED', expected);
/**
 * 持目前憑證向伺服器要求清桌。
 * @param table 待清理的桌次
 */
const clear = table => api('/pos/tables/' + table.id + '/clear', { sessionToken: table.sessionToken }, 'POST', cashierToken);
/**
 * 模擬舊版點餐連結取得本次用餐資料。
 * @param table 桌號與用餐憑證
 */
const session = table => api('/tables/' + table.tableCode + '/session?token=' + table.sessionToken);

/**
 * 依序完成接單、製作及送達。
 * @param id 要送達的訂單編號
 */
async function serve(id) {
  // 由接單、製作完成依序推進至上菜。
  for (const status of ['PREPARING', 'READY', 'SERVED']) {
    assert.equal((await transition(id, status)).status, 200);
  }
}

/**
 * 從實際桌況組合付款時要核對的帳單資料。
 * @param table 收款目標桌次
 */
async function bill(table) {
  // 收銀員目前看到的全場桌況。
  const { data } = await api('/pos/tables', undefined, 'GET', cashierToken);
  // 要建立付款請求的桌次快照。
  const row = data.tables.find(/* 找出準備結帳的桌次 */ t => t.id === table.id);
  return {
    orderIds: row.orders.map(/* 整理結帳須核對的訂單編號 */ o => o.id),
    sessionToken: row.session_token,
    expectedTotal: row.unpaid_total,
    amountPaid: row.unpaid_total,
    method: 'CARD',
  };
}

/**
 * 以測試收銀員登入提交合併結帳。
 * @param t 指定桌次
 * @param receipt 確認後的訂單編號與實收資料
 */
const pay = (t, receipt) => api('/pos/tables/' + t.id + '/checkout', receipt, 'POST', cashierToken);
/**
 * 將競爭操作的回應碼排序，避免測試依賴回覆先後。
 * @param replies 一組並行請求的回應
 */
const statuses = replies => replies.map(/* 擷取每次請求的 HTTP 狀態 */ r => r.status).sort();
/**
 * 從資料庫讀取整桌訂單對應的付款資料。
 * @param t 要核對的測試桌次
 */
const payments = t => sql(
  'SELECT p.* FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.table_id = ?', [t.id]
);

// 比較標頭和舊版連結的桌次驗證。
test('用標頭取得桌次時不快取，拒絕錯桌，仍接受舊版連結', async () => {
  const table = await openTable(); // 測試標頭驗證的桌次。
  const other = await openTable(); // 提供錯誤憑證的另一桌。
  const endpoint = base + '/api/tables/' + table.tableCode + '/session'; // 不在網址夾帶憑證的桌況 API。
  // 以標頭取得的桌況和快取設定。
  const result = await fetch(endpoint, { headers: { 'X-Table-Session': table.sessionToken } });
  assert.equal(result.status, 200);
  assert.match(result.headers.get('cache-control'), /no-store/);
  assert.equal((await result.json()).table.tableCode, table.tableCode);
  // 同時提供正確及錯誤資訊時的驗證結果。
  const wrong = await fetch(endpoint + '?token=' + table.sessionToken, {
    headers: { 'X-Table-Session': other.sessionToken },
  });
  assert.equal(wrong.status, 403);
  assert.equal((await session(table)).status, 200);
});

// 檢查相同請求重試只建立一張訂單。
test('同一請求並行重送只建立一次，重試回傳原單，主動加點可再次成立', async () => {
  const table = await openTable(); // 模擬網路重送的桌次。
  const item = await menuItem(2); // 剛好能再加點一次的限量品項。
  const key = randomUUID(); // 同一次送單重試共用的識別碼。
  // 多個相同請求一起送出的結果。
  const replies = await Promise.all(Array.from({ length: 6 }, /* 同時重送相同內容及編號 */ () => submit(table, [item], key)));
  assert.deepEqual(statuses(replies), [200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(replies.map(/* 核對所有回覆指向相同訂單 */ r => r.data.order.id)).size, 1);
  assert.equal(await stock(item), 1);
  assert.equal((await submit(table, [{ ...item, quantity: 2 }], key)).status, 409);
  assert.equal((await submit(table, [item])).status, 201);
  assert.equal((await session(table)).data.orders.length, 2);
  assert.equal(await stock(item), 0);
  assert.equal((await submit(table, [item], key)).status, 200);
});

// 驗證搶購最後一份只會成功一次。
test('兩桌同搶最後一份，只扣一次且失敗方沒有留下訂單', async () => {
  const a = await openTable(); // 並行搶購的第一桌。
  const b = await openTable(); // 並行搶購的第二桌。
  const item = await menuItem(1); // 兩桌共用的最後一份餐點。
  const result = await Promise.all([submit(a, [item]), submit(b, [item])]); // 同時搶購的下單結果。
  assert.deepEqual(statuses(result), [201, 409]);
  assert.equal(await stock(item), 0);
  const loser = result[0].status === 409 ? a : b; // 未取得庫存的桌次，應查無殘留訂單。
  assert.equal((await session(loser)).data.orders.length, 0);
  assert.equal((await session(loser)).data.table.status, 'AVAILABLE');
});

// 核對多人點餐及多品項失敗時的回滾。
test('同桌多人同時送出不同品項，失敗的多品項訂單完全回滾', async () => {
  const table = await openTable(); // 同桌多人下單的測試桌次。
  const a = await menuItem(5); // 用來檢查整單回滾的充足庫存。
  const b = await menuItem(1); // 只能供應一份的另一個品項。
  assert.equal((await submit(table, [a, b, b])).status, 409);
  assert.equal(await stock(a), 5);
  assert.equal(await stock(b), 1);
  // 相同桌次並行送單的回應。
  const responses = await Promise.all([submit(table, [a]), submit(table, [b])]);
  assert.deepEqual(statuses(responses), [201, 201]);
  assert.equal((await bill(table)).expectedTotal, 240);
});

// 驗證取消時依扣庫快照回補。
test('取消待接單整筆回補重複品項，只回補一次，不回補原本不限量的餐點', async () => {
  const table = await openTable(); // 取消重複品項的測試桌次。
  const a = await menuItem(4); // 取消後應依原份數回補的限量餐點。
  const b = await menuItem(null); // 下單當時沒有庫存限制的餐點。
  // 合併測試兩種庫存模式的下單結果。
  const { data } = await submit(table, [a, { ...a, quantity: 2 }, b]);
  assert.equal(await stock(a), 1);
  assert.equal(await stock(b), null);
  await sql('UPDATE menu_items SET stock=5 WHERE id=?', [b.menuItemId]);
  const id = data.order.id; // 重複取消時使用的同一單號。
  assert.deepEqual(statuses(await Promise.all([cancel(id), cancel(id)])), [200, 409]);
  assert.equal(await stock(a), 4);
  assert.equal(await stock(b), 5);
  const [order] = (await session(table)).data.orders; // 取消後顧客看到的訂單和餐點進度。
  assert.equal(order.status, 'CANCELLED');
  assert.ok(order.items.every(/* 檢查所有明細都標為取消 */ item => item.status === 'CANCELLED'));
  assert.equal((await bill(table)).orderIds.length, 0);
  assert.equal((await clear(table)).status, 200);
});

// 檢查開工和取消的競爭條件。
test('接單與取消同時操作只有一人成功，開始製作後取消不回補', async () => {
  const table = await openTable(); // 廚房接單和外場取消競爭的桌次。
  const item = await menuItem(2); // 檢查開工後庫存的限量品項。
  const id = (await submit(table, [item])).data.order.id; // 同時接單和取消的目標單號。
  // 兩種互斥操作的實際結果。
  const results = await Promise.all([transition(id, 'PREPARING'), cancel(id)]);
  assert.deepEqual(statuses(results), [200, 409]);
  assert.equal(await stock(item), results[0].status === 200 ? 1 : 2);
  const newId = (await submit(table, [item])).data.order.id; // 要在開始製作後取消的新單號。
  await transition(newId, 'PREPARING');
  assert.equal((await cancel(newId)).status, 409);
  const remaining = await stock(item); // 取消已動工餐點前的庫存基準。
  assert.equal((await cancel(newId, 'PREPARING')).status, 200);
  assert.equal(await stock(item), remaining);
});

// 阻止跳過製程及未完全送達時結帳。
test('禁止跳過製程及提早結帳，尚有未上菜的單時整桌保留', async () => {
  const table = await openTable(); // 測試提早結帳的桌次。
  const item = await menuItem(null); // 排除缺貨因素的不限量餐點。
  const first = (await submit(table, [item])).data.order; // 本桌較早成立的訂單。
  await serve(first.id);
  const second = (await submit(table, [item])).data.order; // 本桌尚未完成送餐的訂單。
  assert.equal((await transition(second.id, 'SERVED')).status, 409);
  const original = await bill(table); // 嘗試提早收款時的完整帳單。
  // 逐一嘗試不符合流程的狀態變更。
  for (const status of ['PENDING', 'PREPARING', 'READY']) {
    if (status !== 'PENDING') {
      assert.equal((await transition(second.id, status)).status, 200);
    }
    assert.equal((await pay(table, original)).status, 409);
    assert.equal((await payments(table)).length, 0);
    // 核對拒絕結帳後仍需製作的訂單。
    const active = (await api('/orders/active', undefined, 'GET', kitchenToken)).data.orders.find(/* 核對第二張訂單仍在待處理清單 */ o => o.id === second.id);
    assert.equal(active.status, status);
    assert.equal(active.items[0].status, status);
  }
  assert.equal((await clear(table)).status, 409);
  assert.equal((await cancel(second.id, 'READY')).status, 409);
  assert.equal((await transition(second.id, 'SERVED')).status, 200);
  assert.equal((await pay(table, original)).status, 200);
  assert.equal((await transition(first.id, 'PREPARING')).status, 409);
});

// 檢查帳單版本和金額不符時拒絕付款。
test('舊帳單不會誤收加點，核對桌次、每張訂單、預期金額和實收金額', async () => {
  const table = await openTable(); // 驗證帳單變更的桌次。
  const first = (await submit(table, [await menuItem(null)])).data.order; // 顧客首次點餐的訂單。
  await serve(first.id);
  const old = await bill(table); // 尚未加點前的帳單快照。
  const second = (await submit(table, [await menuItem(null, 90)])).data.order; // 顧客之後追加的訂單。
  await serve(second.id);
  const latest = await bill(table); // 包含加點在內的最新帳單。
  assert.equal(old.expectedTotal, 120);
  assert.equal(latest.expectedTotal, 210);
  // 逐一代入錯誤的帳單識別與金額。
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

// 驗證合併收款和清桌只會各成功一次。
test('兩個收銀端同時合併結帳，只能收一次，找零正確，清桌後拒絕舊請求', async () => {
  const table = await openTable(); // 兩位收銀員同時操作的桌次。
  const item = await menuItem(4, 10.15); // 帶小數價格的找零測試品項。
  for (let n = 0; n < 2; n++) {
    await serve((await submit(table, [item])).data.order.id);
  }
  const cash = { ...await bill(table), method: 'CASH', amountPaid: 50 }; // 包含實收現金的合併結帳資料。
  assert.equal(cash.expectedTotal, 20.30);
  /** 查詢結帳前後用來比較的主要營收指標。 */
  const report = async () => (await api('/admin/analytics', undefined, 'GET', adminToken)).data.kpi;
  const beforePayment = await report(); // 付款前報表的營收與訂單筆數。
  // 同時送出相同結帳的兩份回應。
  const results = await Promise.all([pay(table, cash), pay(table, cash)]);
  assert.deepEqual(statuses(results), [200, 409]);
  assert.equal(results.find(/* 找出成功入帳的回應 */ r => r.status === 200).data.receipt.changeGiven, 29.70);
  const rows = await payments(table); // 資料庫實際寫入的逐單付款。
  assert.equal(rows.length, 2);
  const afterPayment = await report(); // 付款後用來核對營收增量的報表。
  assert.equal(afterPayment.paidOrderCount - beforePayment.paidOrderCount, 2);
  assert.equal(Math.round((afterPayment.totalRevenue - beforePayment.totalRevenue) * 100), 2030);
  assert.equal(afterPayment.totalItemsSold - beforePayment.totalItemsSold, 2);
  assert.equal(rows.reduce(/* 以分加總實際收取的現金 */ (sum, row) => sum + Math.round(Number(row.amount_paid) * 100), 0), 5000);
  assert.equal(rows.reduce(/* 以分核對整桌只記一次找零 */ (sum, row) => sum + Math.round(Number(row.change_given) * 100), 0), 2970);
  // 逐筆核對付款金額及找零紀錄。
  for (const row of rows) {
    assert.equal(Math.round((row.amount_paid - row.change_given) * 100), 1015);
  }
  assert.equal((await session(table)).data.table.status, 'NEEDS_CLEANING');
  assert.equal((await submit(table, [item])).status, 409);
  assert.equal(await stock(item), 2);
  const cleared = await Promise.all([clear(table), clear(table)]); // 兩個收銀端同時清桌的回應。
  assert.deepEqual(statuses(cleared), [200, 409]);
  assert.equal((await session(table)).status, 403);
  assert.equal((await submit(table, [item])).status, 403);
  // 換發憑證後的新桌次資料。
  const current = { ...table, sessionToken: cleared.find(/* 取出唯一成功清桌的結果 */ r => r.status === 200).data.newSessionToken };
  const newOrder = (await submit(current, [item])).data.order; // 新一批客人的訂單，不應受舊操作影響。
  await serve(newOrder.id);
  assert.equal((await pay(table, cash)).status, 409);
  assert.equal((await payments(table)).length, 2);
  assert.equal((await pay(current, { ...await bill(current), method: 'LINE_PAY' })).status, 200);
});

// 驗證加點與結帳不能同時成立。
test('實際並行加點與結帳，不會同時成功或漏掉未付訂單', async () => {
  const table = await openTable(); // 顧客加點和收銀並行的桌次。
  const item = await menuItem(2); // 首次點餐與加點共用的餐點。
  const order = (await submit(table, [item])).data.order; // 第一次成立的有效訂單。
  await serve(order.id);
  const shown = await bill(table); // 加點前交給收銀員的帳單。
  // 同時送出的加點和收款結果。
  const [extra, checkout] = await Promise.all([submit(table, [item]), pay(table, shown)]);
  assert.deepEqual([extra.status, checkout.status], extra.status === 201 ? [201, 409] : [409, 200]);
  const paid = checkout.status === 200; // 判斷由哪個操作先取得桌鎖。
  assert.equal((await payments(table)).length, paid ? 1 : 0);
  assert.equal((await bill(table)).orderIds.length, paid ? 0 : 2);
  assert.equal(await stock(item), paid ? 1 : 0);
});

// 檢查金額欄位範圍和小數位數。
test('同桌加點後總額不可超出付款上限，不接受小數超過兩位的金額', async () => {
  const table = await openTable(); // 測試帳單金額上限的桌次。
  const item = await menuItem(2, 99_999_999.99); // 價格接近可付款上限的餐點。
  const order = (await submit(table, [item])).data.order; // 第一次有效的高額訂單。
  assert.equal((await submit(table, [item])).status, 400);
  assert.equal(await stock(item), 1);
  await serve(order.id);
  const receipt = await bill(table); // 核對金額精度的帳單快照。
  assert.equal((await pay(table, { ...receipt, amountPaid: 100.001 })).status, 400);
  assert.equal((await pay(table, receipt)).status, 200);
  assert.equal((await payments(table)).length, 1);
});

// 驗證盤點與取消交錯時不會遺失回補。
test('兩人同時用相同庫存調整數量只接受一筆，取消與調庫存並行也不會遺失回補', async () => {
  const table = await openTable(); // 驗證庫存併發異動的桌次。
  const item = await menuItem(null); // 由不限量切換為限量的品項。
  /**
   * 以預期原庫存送出盤點變更。
   * @param stock 目標庫存
   * @param expectedStock 畫面原有的庫存量
   */
  const adjust = (stock, expectedStock) =>
    api('/admin/menu/' + item.menuItemId, { stock, expectedStock }, 'PATCH', adminToken);
  assert.equal((await adjust(4)).status, 400);
  assert.deepEqual(statuses(await Promise.all([adjust(4, null), adjust(5, null)])), [200, 409]);
  const start = await stock(item); // 並行編輯後實際生效的份數。
  assert.ok(start === 4 || start === 5);
  const order = (await submit(table, [item])).data.order; // 後續要取消回補的訂單。
  // 同時取消與盤點的兩份回應。
  const [cancelled, adjusted] = await Promise.all([cancel(order.id), adjust(7, start - 1)]);
  assert.equal(cancelled.status, 200);
  assert.ok([200, 409].includes(adjusted.status));
  assert.equal(await stock(item), adjusted.status === 200 ? 8 : start);
});

// 驗證舊單價、庫存衝突和零元交易。
test('購物車調價需重確認，庫存不可覆蓋同時發生的扣減，零元單可結清', async () => {
  const table = await openTable(); // 驗證重新計價的桌次。
  const item = await menuItem(2); // 價格與庫存會被調整的測試餐點。
  /**
   * 以管理員身分修改測試餐點。
   * @param body 要調整的餐點欄位
   */
  const patch = body => api('/admin/menu/' + item.menuItemId, body, 'PATCH', adminToken);
  assert.equal((await patch({ price: null })).status, 400);
  assert.equal((await patch({ price: 0 })).status, 200);
  assert.equal((await submit(table, [item])).status, 409);
  assert.equal(await stock(item), 2);
  // 售價改為零後的有效訂單。
  const free = (await submit(table, [{ ...item, expectedUnitPrice: 0 }])).data.order;
  assert.equal((await patch({ stock: 9, expectedStock: 2 })).status, 409);
  assert.equal(await stock(item), 1);
  assert.equal((await clear(table)).status, 409);
  await serve(free.id);
  const zero = await bill(table); // 總金額為零的結帳請求。
  assert.equal(zero.expectedTotal, 0);
  assert.equal((await pay(table, { ...zero, method: 'CASH' })).status, 200);
  assert.equal((await clear(table)).status, 200);
});

// 核對清桌與下單競爭不會遺留舊單。
test('清桌與同桌重新點餐同時送出，不能讓新單留在舊桌次', async () => {
  const table = await openTable(); // 模擬清桌與送單交錯的桌次。
  const item = await menuItem(1); // 只剩一份的測試品項。
  const first = (await submit(table, [item])).data.order; // 開始清桌前已經成立的訂單。
  assert.equal((await cancel(first.id)).status, 200);
  // 清桌與原客人再次送單的結果。
  const [reset, again] = await Promise.all([clear(table), submit(table, [item])]);
  assert.deepEqual([reset.status, again.status], reset.status === 200 ? [200, 403] : [409, 201]);
  // 直接檢查舊桌次是否殘留未結訂單。
  const open = await sql("SELECT id FROM orders WHERE table_id = ? AND status = 'PENDING'", [table.id]);
  assert.deepEqual((await bill(table)).orderIds, open.map(/* 比對實際未結訂單編號 */ o => o.id));
  assert.equal(open.length, reset.status === 200 ? 0 : 1);
  assert.equal(await stock(item), reset.status === 200 ? 1 : 0);
});

// 測試員工重新訂閱後能補回漏接的單。
test('廚房和收銀加入即時通知後補抓斷線期間的新單，兩端都收到狀態更新', async t => {
  const table = await openTable(); // 檢查員工端斷線補讀的桌次。
  const item = await menuItem(2); // 可在連線前後各點一次的品項。
  /**
   * 按工作台選用登入身分並等待訂閱成功。
   * @param room 要加入的廚房或外場頻道
   */
  async function subscribe(room) {
    // 帶入相符職務的獨立訂閱連線。
    const client = connect(base, { auth: { token: room === 'kitchen' ? kitchenToken : cashierToken }, transports: ['websocket'], forceNew: true, reconnection: false });
    // 結束測試後中斷員工連線。
    t.after(() => client.disconnect());
    await once(client, 'connect', { signal: AbortSignal.timeout(5000) });
    assert.equal(await client.timeout(3000).emitWithAck('join_room', room), true);
    return client;
  }
  const kitchen = await subscribe('kitchen'); // 接收第一筆新單的廚房連線。
  const pos = await subscribe('pos'); // 接收新單和進度異動的外場連線。
  /**
   * 限時等待指定連線收到一次事件。
   * @param socket 目標即時連線
   * @param event 事件名稱
   */
  const waitFor = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(5000) });
  // 下單之前先等待兩端通知。
  const incoming = Promise.all([waitFor(kitchen, 'new_order'), waitFor(pos, 'new_order')]);
  const first = (await submit(table, [item])).data.order; // 在線時送出的首張訂單。
  assert.deepEqual((await incoming).map(/* 核對新單通知中的訂單編號 */ ([o]) => o.id), [first.id, first.id]);
  kitchen.disconnect();
  const extra = (await submit(table, [item])).data.order; // 廚房離線時成立的加點。
  const reconnected = await subscribe('kitchen'); // 重新加入廚房頻道的連線。
  // 重連後補讀的內場訂單快照。
  const active = (await api('/orders/active', undefined, 'GET', kitchenToken)).data.orders.filter(/* 篩選本桌需要製作的單 */ o => o.table_id === table.id);
  assert.deepEqual(active.map(/* 對照離線期間的訂單編號 */ o => o.id), [first.id, extra.id]);
  assert.deepEqual((await bill(table)).orderIds, [first.id, extra.id]);
  // 兩端同時等候的進度事件。
  const changed = Promise.all([waitFor(reconnected, 'order_status_updated'), waitFor(pos, 'order_status_updated')]);
  assert.equal((await cancel(extra.id)).status, 200);
  // 逐一核對兩個工作台收到的通知。
  for (const [event] of await changed) {
    assert.equal(event.orderId, extra.id);
    assert.equal(event.status, 'CANCELLED');
  }
  assert.deepEqual((await bill(table)).orderIds, [first.id]);
  assert.equal(await stock(item), 1);
});

// 確認重送不重播且換桌次會停止舊通知。
test('同桌即時通知、重試不重播、清桌後舊連線收不到下一桌訂單', async t => {
  const table = await openTable(); // 檢查跨桌次通知隔離的桌子。
  const item = await menuItem(null); // 兩批顧客都能點選的不限量餐點。
  /**
   * 模擬顧客以掃碼資訊建立連線並確認桌次。
   * @param details 桌號與當次用餐憑證
   */
  async function join(details) {
    // 帶入桌號和用餐憑證的顧客連線。
    const client = connect(base, { auth: details, transports: ['websocket'], forceNew: true, reconnection: false });
    // 測試結束後中斷顧客連線。
    t.after(() => client.disconnect());
    await once(client, 'connect', { signal: AbortSignal.timeout(5000) });
    assert.equal(await client.timeout(3000).emitWithAck('join_table', details), true);
    return client;
  }
  const guest = await join(table); // 清桌前第一批顧客的連線。
  const received = []; // 比對重送前後實際接到的訂單通知。
  // 收集桌次收到的新單通知。
  guest.on('order_created', o => received.push(o.id));
  const key = randomUUID(); // 相同送單內容重試時沿用的編號。
  // 等候顧客端收到新單事件。
  const created = once(guest, 'order_created', { signal: AbortSignal.timeout(5000) });
  const order = (await submit(table, [item], key)).data.order; // 首次送單建立的訂單。
  assert.equal((await created)[0].id, order.id);
  await submit(table, [item], key);
  // 顧客端等候的餐點進度通知。
  const changed = once(guest, 'order_status_updated', { signal: AbortSignal.timeout(5000) });
  await cancel(order.id);
  assert.equal((await changed)[0].status, 'CANCELLED');
  // 清桌前先監聽桌次失效事件。
  const reset = once(guest, 'session_reset', { signal: AbortSignal.timeout(5000) });
  // 確認伺服器主動斷開舊顧客的連線。
  const disconnected = once(guest, 'disconnect', { signal: AbortSignal.timeout(5000) });
  const cleared = await clear(table); // 清桌後換發的用餐憑證來源。
  await reset;
  await disconnected;
  assert.equal(guest.connected, false);
  await expectSocketDenied(t, table);
  const next = { ...table, sessionToken: cleared.data.newSessionToken }; // 換桌次後的有效掃碼資訊。
  const newcomer = await join(next); // 第二批用餐顧客的獨立連線。
  // 新客人預期收到的訂單通知。
  const nextEvent = once(newcomer, 'order_created', { signal: AbortSignal.timeout(5000) });
  const { data } = await submit(next, [item]); // 新桌次送出的訂單結果。
  assert.equal((await nextEvent)[0].id, data.order.id);
  assert.deepEqual(received, [order.id]);
});

/**
 * 建立獨立的握手測試連線並登記清理。
 * @param t 測試上下文
 * @param auth 握手身分資料
 * @param extraHeaders 模擬瀏覽器用的附加標頭
 */
const authSocket = (t, auth, extraHeaders) => {
  // 為每次握手建立的獨立連線。
  const socket = connect(base, { auth, extraHeaders, transports: ['websocket'], forceNew: true, reconnection: false });
  // 結束握手測試後清理連線。
  t.after(() => socket.disconnect());
  return socket;
};

/**
 * 核對無效連線的拒絕事件。
 * @param t 測試上下文
 * @param auth 預期無法通過的握手身分
 */
async function expectSocketDenied(t, auth) {
  const socket = authSocket(t, auth); // 預期會被拒絕的即時連線。
  // 驗證握手失敗時的錯誤回應。
  const [error] = await once(socket, 'connect_error', { signal: AbortSignal.timeout(5000) });
  assert.equal(error.data.status, 401);
  assert.equal(socket.connected, false);
}

// 檢查公開 API、缺少登入及職務不符時的回應。
test('身分驗證區分未登入與職務不符，公開菜單及持有效桌次的顧客可正常點餐', async () => {
  assert.equal((await api('/auth/login', { username: 'chef', password: 'incorrect' })).status, 401);
  assert.equal((await api('/auth/login', { username: [], password: 42 })).status, 400);
  assert.equal((await api('/menu')).status, 200);
  const table = await openTable(); // 用來比對公開與員工功能的桌次。
  const item = await menuItem(3); // 用來檢查越權請求未變更庫存的餐點。
  assert.equal((await session({ ...table, sessionToken: 'old' })).status, 403);
  const order = (await submit(table, [item])).data.order; // 正常顧客建立的測試單。
  // 各受保護路由與允許的職務。
  for (const [path, allowed] of [
    ['/orders/active', kitchenToken], ['/pos/tables', cashierToken],
    ['/admin/analytics', adminToken], ['/admin/menu', adminToken],
  ]) {
    // 逐一帶入不同角色的登入憑證。
    for (const token of [undefined, 'invalid', kitchenToken, cashierToken, adminToken]) {
      const reply = await api(path, undefined, 'GET', token); // 核對未登入及職務不符回應的結果。
      assert.equal(reply.status, token === allowed ? 200 : !token || token === 'invalid' ? 401 : 403, path);
      if (reply.status !== 200) {
        assert.deepEqual(Object.keys(reply.data), ['message']);
      }
    }
  }
  const path = '/orders/' + order.id + '/status'; // 指定測試單的狀態異動路徑。
  assert.equal((await api(path, { status: 'PREPARING' }, 'PATCH')).status, 401);
  // 不能代替內場開工和備妥的角色。
  for (const token of [cashierToken, adminToken]) {
    assert.equal((await api(path, { status: 'PREPARING' }, 'PATCH', token)).status, 403);
    assert.equal((await api(path, { status: 'READY' }, 'PATCH', token)).status, 403);
  }
  // 無權取消訂單的角色。
  for (const token of [kitchenToken, adminToken]) {
    assert.equal((await api(path, { status: 'CANCELLED', expectedStatus: 'PENDING' }, 'PATCH', token)).status, 403);
  }
  assert.equal(await stock(item), 2);
  assert.equal((await transition(order.id, 'PREPARING')).status, 200);
  assert.equal((await transition(order.id, 'READY')).status, 200);
  assert.equal((await api(path, { status: 'SERVED' }, 'PATCH', kitchenToken)).status, 403);
  assert.equal((await transition(order.id, 'SERVED')).status, 200);
  const shown = await bill(table); // 帳單正確時仍應限制收款權限。
  // 缺少收銀權限的各種登入狀態。
  for (const token of [undefined, kitchenToken, adminToken]) {
    assert.equal((await api('/pos/tables/' + table.id + '/checkout', shown, 'POST', token)).status, token ? 403 : 401);
  }
  assert.equal((await payments(table)).length, 0);
  assert.equal((await pay(table, shown)).status, 200);
  // 無權替外場清桌的登入狀態。
  for (const token of [undefined, kitchenToken, adminToken]) {
    assert.equal((await api('/pos/tables/' + table.id + '/clear', table, 'POST', token)).status, token ? 403 : 401);
  }
  // 沒有管理員權限的登入狀態。
  for (const token of [undefined, kitchenToken, cashierToken]) {
    assert.equal((await api('/admin/menu/' + item.menuItemId, { stock: 7, expectedStock: 2 }, 'PATCH', token)).status, token ? 403 : 401);
    assert.equal((await api('/admin/menu', { categoryId: 1, name: 'Forbidden', price: 10 }, 'POST', token)).status, token ? 403 : 401);
    // 確認營收匯出也有同樣的權限限制。
    const csv = await fetch(base + '/api/admin/analytics/export', {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    assert.equal(csv.status, token ? 403 : 401);
  }
  assert.equal(await stock(item), 2);
  assert.equal((await clear(table)).status, 200);
});

// 逐端核對合併結帳的真正收銀員。
test('合併收款以實際登入的收銀員為準，收據、資料庫、老闆報表與 CSV 一致', async () => {
  const table = await openTable(); // 核對收銀員歸屬的桌次。
  const item = await menuItem(2, 45); // 供兩筆合併收款使用的定價餐點。
  const orders = []; // 逐筆留存用來對照收據的訂單。
  for (let i = 0; i < 2; i++) {
    const order = (await submit(table, [item])).data.order; // 本次加入合併帳單的訂單。
    await serve(order.id);
    orders.push(order.order_no);
  }
  // 從伺服器查得的實際收銀身分。
  const current = (await api('/auth/me', undefined, 'GET', cashierToken)).data.user;
  // 送入指定收銀資訊後的實際結帳結果。
  const result = await pay(table, { ...await bill(table), cashierId: 1, cashier_id: 1 });
  assert.equal(result.status, 200);
  assert.equal(result.data.receipt.cashier.id, current.id);
  assert.equal(result.data.receipt.cashier.displayName, current.displayName);
  assert.deepEqual((await payments(table)).map(/* 從付款列取出操作人員編號 */ p => p.cashier_id), [current.id, current.id]);
  // 收款成功後取得的營收快照。
  const report = (await api('/admin/analytics', undefined, 'GET', adminToken)).data;
  // 登入收銀員名下的統計資料。
  const aggregate = report.cashiers.find(/* 查找登入人員的業績 */ row => row.id === current.id);
  assert.equal(aggregate.username, current.username);
  assert.ok(aggregate.orderCount >= 2 && aggregate.revenue >= 90);
  // 以老闆權限下載的銷售紀錄。
  const response = await fetch(base + '/api/admin/analytics/export', {
    headers: { Authorization: 'Bearer ' + adminToken },
  });
  const lines = (await response.text()).split('\r\n'); // 用來逐筆核對收銀員的匯出列。
  // 每張單據都應記在真實操作者名下。
  for (const order of orders) {
    assert.ok(lines.some(/* 比對每筆 CSV 紀錄的訂單及收銀資訊 */ line => line.includes(order) && line.includes(',' + current.username + ',' + current.displayName + ',')));
  }
});

// 檢查兩人搶收款時只記成功者。
test('兩名收銀員競爭同桌結帳，所有明細歸屬成功者，未登錄的舊帳保留原狀', async () => {
  const table = await openTable(); // 兩名收銀員競爭收款的桌次。
  const item = await menuItem(2, 60); // 每份六十元的測試餐點。
  await sql(`INSERT INTO users (username, password_hash, display_name, role)
    SELECT 'cashier-b', password_hash, '晚班外場', role FROM users WHERE username = 'cashier'`);
  const tokens = [cashierToken, await loginAs('cashier-b')]; // 兩名不同收銀員的登入憑證。
  // 分別核實兩個登入帳號的員工資訊。
  const actors = await Promise.all(tokens.map(/* 用各自憑證查詢身分 */ async token => (await api('/auth/me', undefined, 'GET', token)).data.user));
  assert.notEqual(actors[0].id, actors[1].id);
  for (let i = 0; i < 2; i++) {
    await serve((await submit(table, [item])).data.order.id);
  }
  const shown = await bill(table); // 兩名收銀員看到的同一份帳單。
  // 用不同憑證同時付款的結果。
  const replies = await Promise.all(tokens.map(/* 兩名員工同時送出結帳 */ token =>
    api('/pos/tables/' + table.id + '/checkout', shown, 'POST', token)
  ));
  assert.deepEqual(statuses(replies), [200, 409]);
  // 成功收款者在憑證清單中的索引。
  const winner = replies.findIndex(/* 定位付款成功的收銀員 */ r => r.status === 200);
  assert.equal(replies[winner].data.receipt.cashier.id, actors[winner].id);
  const rows = await payments(table); // 核對所有付款是否歸於同一人的資料。
  assert.deepEqual(rows.map(/* 核對付款的員工歸屬 */ p => p.cashier_id), [actors[winner].id, actors[winner].id]);

  // 模擬升級前未記錄收銀員的付款，不可歸到當前的收銀員或老闆帳號。
  await sql('UPDATE payments SET cashier_id = NULL WHERE id = ?', [rows[0].id]);
  // 包含歷史未記名交易的營收報表。
  const report = (await api('/admin/analytics', undefined, 'GET', adminToken)).data;
  // 沒有收銀員紀錄的歷史交易統計。
  const legacy = report.cashiers.find(/* 查詢未記名的歷史資料 */ row => row.id === null);
  assert.deepEqual(legacy, { id: null, username: null, displayName: null, orderCount: 1, revenue: 60 });
  assert.equal(report.cashiers.reduce(/* 檢查分組加總與總數一致 */ (n, row) => n + row.orderCount, 0), report.kpi.paidOrderCount);
});

// 驗證握手及加入各職務頻道的權限。
test('Socket.IO 在連線時驗證員工和顧客，拒絕跨職務、跨桌訂閱', async t => {
  const table = await openTable(); // 測試頻道權限的顧客桌次。
  const other = await openTable(); // 用來嘗試跨桌訂閱的另一桌。
  // 逐一測試無效或不完整的握手資料。
  for (const auth of [{}, { role: 'CASHIER' }, { token: 'invalid' }, { token: kitchenToken, role: 'CASHIER' },
    { ...table, sessionToken: 'invalid' }]) {
    await expectSocketDenied(t, auth);
  }
  // 已登入的身分和預期可加入的頻道。
  for (const [auth, room] of [[{ token: kitchenToken }, 'kitchen'], [{ token: cashierToken }, 'pos'],
    [{ token: adminToken }, null], [table, null]]) {
    const socket = authSocket(t, auth); // 完成身分驗證的裝置連線。
    await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
    // 個人帳務頻道只能由伺服器按登入身分加入，即使猜中員工編號也不接受前端指定。
    for (const target of ['pos', 'kitchen', 'admin', 'reports', 'cashier:3', 'table:' + table.id]) {
      assert.equal(await socket.timeout(2000).emitWithAck('join_room', target), room === target);
    }
    assert.equal(await socket.timeout(2000).emitWithAck('join_table', table), auth === table);
    assert.equal(await socket.timeout(2000).emitWithAck('join_table', other), false);
  }
});

// 確認成功付款只觸發一次報表更新。
test('只有成功收款才通知老闆重新查詢報表，重抓後營收只增加一次', async t => {
  const table = await openTable(); // 核對報表異動通知的桌次。
  // 用來觸發實際付款的訂單。
  const order = (await submit(table, [await menuItem(null, 25.35)])).data.order;
  const owner = authSocket(t, { token: adminToken }); // 接收營運異動的管理員連線。
  await once(owner, 'connect', { signal: AbortSignal.timeout(5000) });
  /** 以管理員身分重讀完整報表，供比對即時通知。 */
  const report = async () => (await api('/admin/analytics', undefined, 'GET', adminToken)).data;
  const before = await report(); // 收款前的報表快照。
  let refreshes = 0;
  // 計算實際收到的更新通知次數。
  owner.on('report_updated', () => {
    refreshes++;
  });
  const shown = await bill(table); // 目前要結清的桌次帳單。
  assert.equal((await pay(table, shown)).status, 409);
  await serve(order.id);
  // 先監聽報表更新再送出有效付款。
  const updated = once(owner, 'report_updated', { signal: AbortSignal.timeout(5000) });
  assert.equal((await pay(table, shown)).status, 200);
  await updated;
  const after = await report(); // 收款後重新查詢的營收結果。
  assert.notEqual(after.snapshot, before.snapshot);
  assert.equal(after.kpi.paidOrderCount - before.kpi.paidOrderCount, 1);
  assert.equal(Math.round((after.kpi.totalRevenue - before.kpi.totalRevenue) * 100), 2535);
  assert.equal(refreshes, 1);
});

// 登出後再放開桌鎖，檢查舊請求無法入帳。
test('結帳等候桌鎖期間登出，放行後不可用舊登入入帳', async () => {
  const table = await openTable(); // 測試排隊付款期間登出的桌次。
  const item = await menuItem(1); // 建立可收款帳單的限量品項。
  await serve((await submit(table, [item])).data.order.id);
  const shown = await bill(table); // 登出前已確認的帳單。
  const token = await loginAs('cashier'); // 排隊中將被撤銷的收銀登入。
  const blocker = await pool.getConnection(); // 刻意持有桌鎖的獨立資料庫連線。
  let pending;
  try {
    await blocker.beginTransaction();
    await blocker.query('SELECT id FROM dining_tables WHERE id = ? FOR UPDATE', [table.id]);
    pending = api('/pos/tables/' + table.id + '/checkout', shown, 'POST', token);
    // 只檢查本測試容器中同一個資料庫帳號的查詢，確定已通過 HTTP 驗證並開始等候桌鎖。
    const deadline = Date.now() + 4000; // 等待付款開始排隊的最晚時間。
    while (true) {
      const active = await sql('SHOW FULL PROCESSLIST'); // 用來確認付款已等待資料庫鎖的執行清單。
      if (active.some(/* 確認結帳查詢已在資料庫等待鎖 */ row => row.Info?.includes('FROM dining_tables WHERE id = ' + table.id + ' FOR UPDATE'))) {
        break;
      }
      assert.ok(Date.now() < deadline, '結帳未進入等候桌鎖狀態');
      await delay(20);
    }
    // 讓等待中的付款失去授權的登出結果。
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

// 驗證登出只撤銷指定登入且逾期後不能使用。
test('登出立即撤銷 API 和現有 Socket，不影響同帳號其他登入，過期登入不可重用', async t => {
  const token = await loginAs('cashier'); // 本次要撤銷的收銀工作階段。
  const socket = authSocket(t, { token }); // 與本次登入綁定的即時連線。
  await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  assert.equal(await socket.timeout(2000).emitWithAck('join_room', 'pos'), true);
  // 確認登出時即時連線也會中斷。
  const closed = once(socket, 'disconnect', { signal: AbortSignal.timeout(5000) });
  // 主動撤銷指定登入的 HTTP 回應。
  const reply = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  assert.equal(reply.status, 204);
  await closed;
  assert.equal((await api('/auth/me', undefined, 'GET', token)).status, 401);
  await expectSocketDenied(t, { token });
  assert.equal((await api('/auth/me', undefined, 'GET', cashierToken)).status, 200);
  const expired = await loginAs('chef'); // 用來模擬逾期的廚房憑證。
  const me = await api('/auth/me', undefined, 'GET', expired); // 工作階段逾期後重新查詢身分的結果。
  await sql('UPDATE staff_sessions SET expires_at = NOW() - INTERVAL 1 SECOND WHERE id = ?', [me.data.sessionId]);
  assert.equal((await api('/orders/active', undefined, 'GET', expired)).status, 401);
  await expectSocketDenied(t, { token: expired });
});

// 停權或換職後驗證既有連線無法取得訂單。
test('在職員工遭停用或改職，舊登入無權讀取或接收新單', async t => {
  const table = await openTable(); // 檢查停權後通知隔離的測試桌次。
  const item = await menuItem(1); // 用來觸發新單事件的餐點。
  await sql(`INSERT INTO users (username, password_hash, display_name, role)
     SELECT 'temp-staff', password_hash, '臨時員工', role FROM users WHERE username = 'chef'`);
  const token = await loginAs('temp-staff'); // 臨時員工尚有權限時的登入憑證。
  const socket = authSocket(t, { token }); // 停權前已經建立的員工連線。
  await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  assert.equal(await socket.timeout(2000).emitWithAck('join_room', 'kitchen'), true);
  const received = []; // 用來確認舊身分收不到新單的事件紀錄。
  // 記錄可能誤送的新單。
  socket.on('new_order', data => received.push(data));
  await sql("UPDATE users SET is_active = 0 WHERE username = 'temp-staff'");
  assert.equal((await api('/auth/login', { username: 'temp-staff', password: '123456' })).status, 401);
  assert.equal((await api('/orders/active', undefined, 'GET', token)).status, 401);
  await expectSocketDenied(t, { token });
  // 等候職務變更後中斷舊連線。
  const closed = once(socket, 'disconnect', { signal: AbortSignal.timeout(5000) });
  await submit(table, [item]);
  await closed;
  assert.deepEqual(received, []);
  await sql("UPDATE users SET is_active = 1, role = 'CASHIER' WHERE username = 'temp-staff'");
  assert.equal((await api('/pos/tables', undefined, 'GET', token)).status, 401);
  await expectSocketDenied(t, { token });
});

// 驗證同一瀏覽器跨職務登入及換班隔離。
test('瀏覽器同時登入兩個職務，Cookie 分開，換班後舊工作台不能用新身分結帳', async t => {
  /**
   * 模擬瀏覽器從特定角色入口登入。
   * @param username 測試帳號
   * @param portal 登入頁面指定的角色
   * @param cookie 同瀏覽器既有的 Cookie
   */
  const login = (username, portal, cookie = '') => fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Staff-Role': portal, cookie },
    body: JSON.stringify({ username, password: '123456' }),
  });
  assert.equal((await login('chef', 'CASHIER')).status, 403);
  const chef = await login('chef', 'KITCHEN'); // 同一瀏覽器的廚房登入結果。
  const cashier = await login('cashier', 'CASHIER'); // 同一瀏覽器的收銀登入結果。
  const kitchenCookie = chef.headers.get('set-cookie').split(';')[0]; // 只屬於廚房職務的登入 Cookie。
  // 只屬於收銀職務的登入 Cookie。
  const cashierCookie = cashier.headers.get('set-cookie').split(';')[0];
  const cookie = kitchenCookie + '; ' + cashierCookie; // 模擬瀏覽器同時保存兩個職務的 Cookie。
  assert.match(chef.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(chef.headers.get('set-cookie'), /SameSite=Strict/i);
  assert.equal((await chef.json()).token, undefined);
  const sessionId = (await cashier.json()).sessionId; // 換班前由舊工作台保存的登入編號。
  /**
   * 模擬員工分頁附帶 Cookie 與工作台身分查詢。
   * @param role 工作台角色
   * @param path API 路徑
   * @param currentCookie 瀏覽器本次送出的 Cookie
   * @param headers 附加登入編號等標頭
   */
  const get = (role, path, currentCookie = cookie, headers = {}) => fetch(base + '/api' + path, {
    headers: { 'X-Staff-Role': role, cookie: currentCookie, ...headers },
  });
  assert.equal((await get('KITCHEN', '/orders/active')).status, 200);
  assert.equal((await get('KITCHEN', '/pos/tables')).status, 403);
  assert.equal((await get('CASHIER', '/pos/tables', kitchenCookie)).status, 401);
  assert.equal((await get('CASHIER', '/pos/tables', cookie, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await get('CASHIER', '/pos/tables')).status, 200);
  // 以 Cookie 驗證的收銀工作台連線。
  const socket = authSocket(t, { role: 'CASHIER', sessionId }, { Cookie: cookie });
  await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  assert.equal(await socket.timeout(2000).emitWithAck('join_room', 'pos'), true);
  // 新收銀員登入時預期發生的舊連線中斷。
  const disconnected = once(socket, 'disconnect', { signal: AbortSignal.timeout(5000) });
  const newLogin = await login('cashier', 'CASHIER', cookie); // 同一瀏覽器換班後的登入結果。
  // 供核對舊工作台不能借用新身分的 Cookie。
  const replacement = newLogin.headers.get('set-cookie').split(';')[0];
  await disconnected;
  assert.equal((await get('CASHIER', '/pos/tables', cookie)).status, 401);
  assert.equal((await get('CASHIER', '/pos/tables', replacement, { 'X-Staff-Session': sessionId })).status, 401);
  assert.equal((await get('KITCHEN', '/orders/active')).status, 200);
  assert.equal((await get('CASHIER', '/pos/tables', replacement)).status, 200);
});
