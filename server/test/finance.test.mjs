import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { api, loginAs, startServer } from './environment.mjs';

let cashier, chef, boss;
// 啟動隔離資料庫與 API，取得各角色憑證。
before(async () => {
  await startServer();
  [cashier, chef, boss] = await Promise.all(['cashier', 'chef', 'boss'].map(loginAs));
});

/**
 * 以指定身分查詢 API 並取出資料。
 * @param path 相對於 API 根目錄的路徑
 * @param role 測試員工登入憑證
 */
const get = async (path, role = cashier) => (await api(path, undefined, 'GET', role)).data;
/**
 * 從外場快照取得指定桌次。
 * @param code 要查找的桌號
 */
const desk = async code => (await get('/pos/tables')).tables.find(/* 依桌號比對目前桌次 */ table => table.table_code === code);
/**
 * 執行需要桌次憑證的外場動作。
 * @param table 目前桌次快照
 * @param name 動作路徑
 * @param data 這次操作的附加參數
 * @param role 執行操作的員工憑證
 */
const action = (table, name, data = {}, role = cashier) =>
  api(`/pos/tables/${table.id}/${name}`, { sessionToken: table.session_token, ...data }, 'POST', role);
/**
 * 依目前桌次模擬顧客送單。
 * @param table 包含桌號與憑證的桌次
 * @param items 餐點明細清單
 * @param extra 覆寫重試編號或其他欄位的資料
 */
const place = (table, items, extra = {}) => api('/orders', {
  tableCode: table.table_code, sessionToken: table.session_token, items, requestId: randomUUID(), ...extra,
});
const fries = { menuItemId: 4, quantity: 1, expectedUnitPrice: 120 }; // 一份定價 120 元的測試薯條。
const coffee = { menuItemId: 5, quantity: 1, expectedUnitPrice: 90 }; // 一份定價 90 元的測試咖啡。

/**
 * 讓顧客送單、廚房製作並由外場送達，回傳可結帳的訂單編號。
 * @param table 目前的桌次和用餐憑證
 * @param dish 本張訂單的餐點與預期售價
 */
async function serve(table, dish) {
  const { order } = (await place(table, [dish])).data; // 這次從下單推進到送達的訂單。
  // 製作及備妥由廚房負責，最後的送達由外場確認。
  for (const status of ['PREPARING', 'READY', 'SERVED']) {
    assert.equal((await api('/orders/' + order.id + '/status', { status }, 'PATCH',
      status === 'SERVED' ? cashier : chef)).status, 200);
  }
  return order.id;
}

// 核對折抵分帳、重複退款和交班差額。
test('開班後兩單折抵 10 元，混合收款 200 元，一次入帳、整筆退款與交班對帳', async () => {
  const shift = await api('/pos/shifts', { opening: 500 }, 'POST', cashier); // 備用金五百元的測試班次。
  assert.equal(shift.status, 201);
  assert.equal((await api('/pos/shifts', { opening: 500 }, 'POST', cashier)).status, 409);
  const table = await desk('A1'); // 本次要合併收款的 A1 桌。
  const ids = [await serve(table, fries), await serve(table, coffee)]; // 原單及加點需一起結清的編號。
  // 折抵十元並混用現金和刷卡的結帳內容。
  const bill = {
    orderIds: ids, expectedTotal: 210, method: 'CASH', amountPaid: 200, discount: 10,
    tenders: [{ method: 'CASH', amount: 80 }, { method: 'CARD', amount: 120 }],
  };
  // 逐一代入不合法的折抵與分帳組合。
  for (const bad of [{ discount: -1 }, { discount: 211 }, { amountPaid: 199 }, { tenders: [] },
    { tenders: [{ method: 'CASH', amount: 201 }] }]) {
    assert.ok((await action(table, 'checkout', { ...bill, ...bad })).status >= 400);
  }
  const paid = await action(table, 'checkout', bill); // 有效分帳第一次送出的結果。
  assert.equal(paid.status, 200);
  const { receipt } = paid.data; // 後續核對明細與退款的收據。
  assert.equal(receipt.totalDue, 200);
  assert.equal(receipt.discount, 10);
  assert.equal((await action(table, 'checkout', bill)).status, 409);
  const stats = await get('/admin/analytics', boss); // 檢查分帳沒有重複計入營收的統計。
  assert.equal(stats.kpi.totalRevenue, 200);
  assert.equal(stats.reconciliation.mismatchCount, 0);
  assert.deepEqual(stats.paymentMethods.map(/* 抽出每種支付方式的實際入帳金額 */ v => [v.method, v.totalAmount]), [['CARD',120],['CASH',80]]);
  const finance = await get('/pos/finance'); // 包含當班現金和最近收據的個人帳務。
  assert.equal(finance.shift.expected, 580);
  assert.equal(finance.receipts[0].id, receipt.id);
  assert.equal(finance.receipts[0].items.length, 2);
  /**
   * 向同一張收據送出整筆退款請求。
   * @param token 用來驗證退款權限的員工憑證
   */
  const refund = token => api('/pos/receipts/' + receipt.id + '/refund', { reason: '重複刷卡' }, 'POST', token);
  assert.equal((await refund(chef)).status, 403);
  // 不可被轉型成既有收據的錯誤編號。
  for (const invalid of [receipt.id + '.0', 'not-an-id', '0', '1e0']) {
    // 無效編號的退款回應。
    const reply = await api('/pos/receipts/' + invalid + '/refund', { reason: '無效單號' }, 'POST', cashier);
    assert.equal(reply.status, 400);
  }
  assert.equal((await get('/pos/finance')).shift.expected, 580);
  const race = await Promise.all([refund(cashier), refund(cashier)]); // 同一收據同時沖回兩次的結果。
  assert.deepEqual(race.map(/* 比較兩個並行請求的狀態碼 */ r => r.status).sort(), [200,409]);
  assert.equal((await get('/admin/analytics', boss)).kpi.totalRevenue, 0);
  assert.equal((await get('/pos/finance')).shift.expected, 500);
  // 另一台裝置還沒收到退款通知時，交班仍須拒絕舊的盤點依據。
  const stale = await api('/pos/shifts/' + shift.data.id + '/close', {
    counted: 580, expected: finance.shift.expected,
  }, 'POST', cashier);
  assert.equal(stale.status, 409);
  assert.match(stale.data.message, /重新盤點/);
  assert.equal((await get('/pos/finance')).shift.id, shift.data.id);
  /** 使用相同班次及實點金額重送交班以驗證防重。 */
  const close = () => api('/pos/shifts/' + shift.data.id + '/close', { counted: 499, expected: 500 }, 'POST', cashier);
  assert.equal((await api('/pos/shifts/' + shift.data.id + '.0/close', { counted: 499 }, 'POST', cashier)).status, 400);
  assert.equal((await close()).data.difference, -1);
  assert.equal((await close()).status, 409);
  assert.equal((await get('/pos/finance')).shift, null);
});

// 全額折抵仍要有結帳紀錄，不能讓先前的分帳或餐點原價流入現金與營收。
test('全額折抵產生零元收據，只增加已結帳筆數，不增加現金或營收', async () => {
  const before = await get('/admin/analytics', boss); // 結帳前的營收和筆數。
  const shift = await api('/pos/shifts', { opening: 500 }, 'POST', cashier); // 獨立測試班次。
  assert.equal(shift.status, 201);
  const table = await desk('B2'); // 這次全額折抵的桌次。
  const orderId = await serve(table, fries); // 原價 120 元的已送餐訂單。
  const bill = { orderIds: [orderId], expectedTotal: 120, method: 'CASH', amountPaid: 0, discount: 120 }; // 不另外收款。
  // 若夾帶先前的分帳金額，必須拒絕，訂單仍可使用正確金額結清。
  const invalid = await action(table, 'checkout', { ...bill, tenders: [{ method: 'CASH', amount: 50 }] });
  assert.equal(invalid.status, 400);
  const paid = await action(table, 'checkout', bill); // 正式送出全額折抵的結果。
  assert.equal(paid.status, 200);
  const finance = await get('/pos/finance'); // 從收銀員的帳務重新讀取收據。
  assert.equal(finance.shift.expected, 500);
  const receipt = finance.receipts[0]; // 最新收據應與剛結清的交易相符。
  assert.equal(receipt.id, paid.data.receipt.id);
  assert.equal(receipt.discount, 120);
  assert.equal(receipt.totalDue, 0);
  assert.equal(receipt.amountPaid, 0);
  assert.equal(receipt.changeGiven, 0);
  assert.deepEqual(receipt.tenders, [{ method: 'CASH', amount: 0 }]);
  const after = await get('/admin/analytics', boss); // 確認老闆看到一張新訂單且對帳無差額。
  assert.equal(after.kpi.paidOrderCount, before.kpi.paidOrderCount + 1);
  assert.equal(after.kpi.totalRevenue, before.kpi.totalRevenue);
  assert.equal(after.reconciliation.mismatchCount, 0);
  const closed = await api('/pos/shifts/' + shift.data.id + '/close', { counted: 500, expected: 500 }, 'POST', cashier); // 核對交班差額。
  assert.equal(closed.data.difference, 0);
});
