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
 * 以管理員身分讀取進階營運分析。
 * @param days 要驗證的查詢天數
 */
const report = (days = 7) => get('/admin/operations?days=' + days, boss);

// 驗證折抵、退款、人均、耗時與成本缺漏。
test('進階分析分開計算折抵、退款、人均、製作及服務時間，只以完整配方推算毛利', async () => {
  // 逐一核對非管理員職務的存取限制。
  for (const role of [cashier, chef]) {
    assert.equal((await api('/admin/operations', undefined, 'GET', role)).status, 403);
  }
  assert.equal((await api('/admin/operations?days=0', undefined, 'GET', boss)).status, 400);
  const empty = await report(90); // 無交易時的九十天統計。
  assert.equal(empty.sales.net, 0);
  assert.equal(empty.sales.growth, null);
  assert.equal(empty.cost.profit, null);
  assert.equal(empty.visits.perGuest, null);
  assert.equal(empty.service.responseSeconds, null);
  // 新增成本可控的測試食材。
  const ingredient = await api('/admin/ingredients', {
    name: '馬鈴薯', unit: 'g', stock: 1000, threshold: 300, unitCost: 0.1,
  }, 'POST', boss);
  const catalog = await get('/admin/inventory', boss); // 綁定配方前的庫存與餐點版本。
  assert.equal((await api('/admin/recipes/4', {
    revision: catalog.items.find(/* 查找要綁定配方的薯條 */ item => item.id === 4).revision,
    parts: [{ ingredientId: ingredient.data.id, quantity: 150 }],
  }, 'PUT', boss)).status, 200);
  const table = await desk('A1'); // 要登記人數及服務需求的桌次。
  assert.equal((await action(table, 'open', { guestCount: 2 })).status, 200);
  // 本次用餐的服務紀錄。
  const service = await api('/tables/A1/requests', {
    sessionToken: table.session_token, kind: 'WATER', requestId: randomUUID(),
  });
  // 依序受理並完成服務的進度。
  for (const status of ['ACCEPTED', 'COMPLETED']) {
    assert.equal((await api(`/pos/tables/${table.id}/requests/${service.data.id}`, {
      sessionToken: table.session_token, status,
    }, 'PATCH', cashier)).status, 200);
  }

  /**
   * 建立多張訂單、送餐並合併結帳，供報表核對。
   * @param deskRow 測試桌次
   * @param dishes 每次送單的餐點組合
   * @param discount 整桌折抵金額
   * @param gross 預期的折抵前總額
   */
  async function sell(deskRow, dishes, discount, gross) {
    const orderIds = []; // 要一起收款的訂單編號。
    // 逐筆送出的餐點組合。
    for (const dish of dishes) {
      const { order } = (await place(deskRow, [dish])).data; // 這次送單成立的訂單。
      orderIds.push(order.id);
      // 將每筆訂單依序送達的操作。
      for (const status of ['PREPARING', 'READY', 'SERVED']) {
        assert.equal((await api('/orders/' + order.id + '/status', { status }, 'PATCH',
          status === 'SERVED' ? cashier : chef)).status, 200);
      }
    }
    // 折抵後實際收款的結果。
    const response = await action(deskRow, 'checkout', {
      orderIds, expectedTotal: gross, amountPaid: gross - discount, discount, method: 'CASH',
    });
    assert.equal(response.status, 200);
    return response.data.receipt.id;
  }

  await sell(table, [fries, fries], 40, 240);
  const receiptId = await sell(await desk('B1'), [coffee], 0, 90); // 之後要沖回的測試收據。
  const current = await report(30); // 退款前的三十天營運結果。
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
  assert.equal(current.stations.find(/* 核對炸物站製作統計 */ s => s.station === 'FRY').lines, 2);
  assert.equal((await api('/pos/receipts/' + receiptId + '/refund', { reason: '重複點飲品' }, 'POST', cashier)).status, 200);
  const final = await report(); // 沖回後重查的營收、成本及毛利。
  assert.equal(final.sales.refunds, 90);
  assert.equal(final.sales.net, 200);
  assert.equal(final.visits.count, 1);
  assert.equal(final.sales.net, (await get('/admin/analytics', boss)).kpi.totalRevenue);
});
