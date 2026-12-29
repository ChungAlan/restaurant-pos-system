import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { api, base, loginAs, startServer } from './environment.mjs';

let boss, cashier, chef;
// 啟動隔離資料庫與 API，取得各角色憑證。
before(async () => {
  await startServer();
  [boss, cashier, chef] = await Promise.all(['boss', 'cashier', 'chef'].map(loginAs));
});

/**
 * 以管理員身分操作菜單 API。
 * @param path 管理路由下的相對路徑
 * @param data 要提交的內容
 * @param method HTTP 方法
 */
const admin = (path, data, method) => api('/admin/' + path, data, method, boss);
/** 讀取顧客可見的最新菜單。 */
const menu = async () => (await api('/menu')).data;

// 驗證預設飲品規格可以實際下單。
test('新展示站內建飲品規格，顧客能選甜度、冰量並加珍珠', async () => {
  const data = await menu(); // 新展示資料庫的預設菜單。
  // 內建可調整規格的鮮奶茶。
  const drink = data.items.find(/* 以名稱找出示範飲品 */ item => item.name === '鮮奶冬瓜檸檬');
  // 按綁定順序找出的規格群組。
  const groups = drink.groupIds.map(/* 依綁定編號整理各組內容 */ id => data.groups.find(/* 比對群組編號 */ g => g.id === id));
  assert.deepEqual(groups.map(/* 擷取規格名稱查驗排序 */ g => g.name), ['甜度', '冰量', '飲品加料']);
  // 微糖、少冰和珍珠對應的選項編號。
  const ids = ['微糖', '少冰', '珍珠'].map(/* 按名稱取得各組指定選項 */ (label, i) => groups[i].choices.find(/* 比對指定的選項文字 */ c => c.name === label).id);
  // 實際點選三個規格後的訂單。
  const result = await place(await table('A2'), [{
    menuItemId: drink.id, choiceIds: ids, quantity: 1, expectedUnitPrice: 95,
  }]);
  assert.equal(result.status, 201);
  assert.equal(result.data.order.total_amount, 95);
  assert.equal((await status(result.data.order, 'PENDING', 'CANCELLED', cashier)).status, 200);
});

// 使用有管理權限的帳號，確認無效路徑不會誤改其他分類。
test('科學記號分類編號不能修改顧客可見的菜單分類', async () => {
  const { categories } = await menu(); // 修改前的完整分類順序與名稱。
  const path = 'categories/' + categories[0].id + 'e0'; // 若直接轉成數字就會指向第一個分類。
  assert.equal((await admin(path, { name: '錯誤編號', sortOrder: 1 }, 'PATCH')).status, 400);
  assert.deepEqual((await menu()).categories, categories);
});

// 檢查分類維護權限與刪除限制。
test('只有老闆可維護分類，顧客按指定順序看到分類，有餐點的分類不得刪除', async () => {
  const category = { name: '冰品', sortOrder: 12 }; // 要測試排序的新增分類。
  // 逐一核對沒有管理權限的身分。
  for (const token of [chef, cashier]) {
    assert.equal((await api('/admin/categories', category, 'POST', token)).status, 403);
  }
  const created = await admin('categories', category); // 管理員建立分類的結果。
  assert.equal(created.status, 201);
  const path = 'categories/' + created.data.id; // 後續編輯及刪除分類的路徑。
  assert.equal((await admin(path, { name: '季節冰品', sortOrder: 0 }, 'PATCH')).status, 200);
  assert.equal((await menu()).categories[0].name, '季節冰品');
  assert.equal((await admin('categories/1', {}, 'DELETE')).status, 409);
  assert.equal((await admin(path, {}, 'DELETE')).status, 200);
  assert.ok(!(await menu()).categories.some(/* 確認新增的分類是否存在 */ c => c.id === created.data.id));
});

// 驗證照片處理和欄位檢查。
test('餐點可換分類、改名、標籤、補庫存及上傳照片，格式錯誤不改動原餐點', async () => {
  // 用來測試上傳與轉檔的小型 PNG。
  const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  // 新增含照片餐點的結果。
  const created = await admin('menu', { categoryId: 1, name: '茶', price: 30, stock: 2 });
  assert.equal(created.status, 201);
  const id = created.data.id; // 後續讀取與修改使用的餐點編號。
  /**
   * 修改測試餐點的指定欄位。
   * @param body 欲修改的表單資料
   */
  const update = body => admin('menu/' + id, body, 'PATCH');
  /** 依編號讀回本次新建的餐點。 */
  const get = async () => (await menu()).items.find(/* 按新增編號取得餐點 */ item => item.id === id);
  assert.equal((await update({
    categoryId: 3, name: '阿薩姆', description: '熱泡', tags: ['招牌', '無糖'], photo,
    price: 52.5, stock: 4, expectedStock: 2,
  })).status, 200);
  const item = await get(); // 剛建立的品項快照。
  assert.equal(item.name, '阿薩姆');
  assert.equal(item.description, '熱泡');
  assert.equal(item.category_id, 3);
  assert.deepEqual(item.tags, ['招牌', '無糖']);
  assert.equal(item.stock, 4);
  assert.equal(Number(item.price), 52.5);
  assert.match(item.image_url, /^\/api\/menu\/photos\//);
  const image = await fetch(base + item.image_url); // 依公開圖片網址取得的內容。
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /^image\//);
  assert.equal((await update({ photo: 'data:image/png;base64,dGVzdA==', name: '無效' })).status, 400);
  assert.deepEqual(await get(), item);
  assert.equal((await update({ isAvailable: false })).status, 200);
  assert.equal(await get(), undefined);
  assert.equal((await update({ isAvailable: true, photo: null })).status, 200);
  assert.equal((await get()).image_url, null);
  assert.equal((await fetch(base + item.image_url)).status, 404);
});

/**
 * 建立規格選項資料。
 * @param name 選項名稱
 * @param price 加價金額
 * @param available 是否開放點選
 */
const choice = (name, price = 0, available = true) => ({ name, price, available });
/**
 * 建立群組並取得後端產生的選項編號。
 * @param name 群組名稱
 * @param min 最少選取數
 * @param max 最多選取數
 * @param choices 選項清單
 */
const group = async (name, min, max, choices) => {
  // 群組新增回應，包含可再查詢的編號。
  const result = await admin('groups', { name, min, max, choices });
  assert.equal(result.status, 201, result.data.message);
  return (await admin('menu')).data.groups.find(/* 依新增結果查找群組 */ g => g.id === result.data.id);
};

// 檢查共用群組限制與同步編輯。
test('共用群組可跨餐點套用，限制選擇數量，防止不合法加價與同時覆寫', async () => {
  const g = await group('溫度', 1, 1, [choice('冰'), choice('熱', 5)]); // 必選一項的溫度設定。
  assert.ok(!(await menu()).groups.some(/* 檢查群組是否被公開 */ row => row.id === g.id));
  // 逐一測試共用規格的不同餐點。
  for (const id of [5, 6]) {
    assert.equal((await admin('menu/' + id, { groupIds: [g.id] }, 'PATCH')).status, 200);
  }
  const path = 'groups/' + g.id; // 待修改群組的 API 路徑。
  assert.equal((await admin(path, {}, 'DELETE')).status, 409);
  // 逐項套用不合法的規格變更。
  for (const change of [{ min: 2 }, { max: 3 }, { choices: [choice('熱', -1)] },
    { choices: [choice('熱', 1.234)] }, { choices: [choice('熱'), choice('熱')] }]) {
    assert.equal((await admin(path, { ...g, ...change }, 'PUT')).status, 400);
  }
  // 使用原版本提交的選項異動。
  const edit = { ...g, choices: [g.choices[0], { ...g.choices[1], price: 6, available: false }] };
  assert.equal((await admin(path, edit, 'PUT')).status, 200);
  assert.equal((await admin(path, g, 'PUT')).status, 409);
  const data = await menu(); // 規格更新後的顧客菜單。
  assert.equal(data.groups.find(/* 比對修改後的群組 */ row => row.id === g.id).choices[1].available, false);
  // 核對綁定同組的各餐點。
  for (const id of [5, 6]) {
    assert.deepEqual(data.items.find(/* 查找不同餐點套用的群組 */ item => item.id === id).groupIds, [g.id]);
    assert.equal((await admin('menu/' + id, { groupIds: [] }, 'PATCH')).status, 200);
  }
  assert.equal((await admin(path, {}, 'DELETE')).status, 200);
});

/**
 * 取得掃碼點餐需要的桌次資料。
 * @param code 要測試的桌號
 */
async function table(code) {
  const tables = await api('/pos/tables', undefined, 'GET', cashier); // 外場查到的即時桌況。
  // 指定桌號與用餐憑證。
  const t = tables.data.tables.find(/* 依桌號比對目前桌次 */ row => row.table_code === code);
  return { tableCode: code, sessionToken: t.session_token, id: t.id };
}

/**
 * 將客製化品項送至點餐 API。
 * @param desk 桌號和用餐憑證
 * @param items 含預期價格和選項的明細
 * @param requestId 測試重送時沿用的識別碼
 */
const place = (desk, items, requestId = randomUUID()) => api('/orders', { ...desk, items, requestId });
/**
 * 以指定角色推進訂單。
 * @param order 要操作的訂單
 * @param from 畫面上的原進度
 * @param to 要變更的進度
 * @param role 員工登入憑證
 */
const status = (order, from, to, role) =>
  api('/orders/' + order.id + '/status', { expectedStatus: from, status: to }, 'PATCH', role);

// 驗證後端重新計價和防止重複扣庫。
test('後端驗證必選、複選上限、停售、跨品項、偽造金額，規格共用庫存且重送及取消只計一次', async () => {
  const desk = await table('A1'); // 規格驗證使用的 A1 桌。
  // 只允許選一項的份量設定。
  const size = await group('份量', 1, 1, [choice('小份'), choice('大份', 10.25)]);
  // 允許最多兩項的加料設定。
  const extras = await group('加料', 0, 2, [choice('蛋', 15), choice('肉', 50.1), choice('起司', 5), choice('蝦', 10, false)]);
  const other = await group('其他', 0, 1, [choice('醬包')]); // 未與此餐點綁定的其他群組。
  // 含兩組規格的限量餐點。
  const item = await admin('menu', { categoryId: 1, name: '燒肉飯', price: 100.1, stock: 3, groupIds: [size.id, extras.id] });
  // 份量選項的兩個編號。
  const [small, big] = size.choices.map(/* 取得可傳入訂單的份量選項編號 */ c => c.id);
  // 各加料的後端選項編號。
  const [egg, meat, cheese, shrimp] = extras.choices.map(/* 取得加料選項編號 */ c => c.id);
  // 一份只選基本規格的餐點。
  const plain = { menuItemId: item.data.id, quantity: 1, expectedUnitPrice: 100.1, choiceIds: [small] };
  // 兩份包含加價選項的同款餐點。
  const loaded = { ...plain, quantity: 2, choiceIds: [meat, egg, big], expectedUnitPrice: 175.45, note: '蛋分開' };
  // 逐一嘗試違反規格及價格限制的資料。
  for (const bad of [
    { choiceIds: [] }, { choiceIds: [small, big], expectedUnitPrice: 110.35 },
    { choiceIds: [small, egg, meat, cheese], expectedUnitPrice: 170.2 },
    { choiceIds: [small, shrimp], expectedUnitPrice: 110.1 }, { choiceIds: [small, other.choices[0].id] },
    { choiceIds: [small, small] }, { choiceIds: [big] }, { options: { 肉: '免費' } }, { note: 'x'.repeat(256) },
  ]) {
    assert.ok([400, 409].includes((await place(desk, [{ ...plain, ...bad }])).status), JSON.stringify(bad));
  }
  /** 讀取客製餐點在不同規格間共用的剩餘份數。 */
  const stock = async () => (await menu()).items.find(/* 依餐點主鍵查詢庫存 */ row => row.id === plain.menuItemId).stock;
  assert.equal((await place(desk, [loaded, loaded])).status, 409);
  assert.equal(await stock(), 3);
  const requestId = randomUUID(); // 用同一識別碼檢查重送不重複扣庫。
  const result = await place(desk, [plain, loaded], requestId); // 不同規格一起送單的結果。
  assert.equal(result.status, 201, result.data.message);
  assert.equal(result.data.order.total_amount, 451);
  assert.equal(await stock(), 0);
  assert.equal((await place(desk, [plain, { ...loaded, choiceIds: [big, egg, meat] }], requestId)).status, 200);
  assert.equal((await place(desk, [plain, { ...loaded, note: '不同內容' }], requestId)).status, 409);
  assert.equal((await status(result.data.order, 'PENDING', 'CANCELLED', cashier)).status, 200);
  assert.equal(await stock(), 3);
});

// 跨工作台檢查歷史價格和選項快照。
test('送單後改價或改名，內外場、收據、排行榜與營收 CSV 仍使用原本的加價和備註', async () => {
  const desk = await table('B2'); // 用來確認歷史單據的 B2 桌。
  const g = await group('配菜', 1, 1, [choice('玉米', 10.15)]); // 要在送單後修改的配菜規格。
  // 測試歷史價格的主餐。
  const meal = await admin('menu', { categoryId: 1, name: '沙拉', price: 50.1, groupIds: [g.id] });
  // 包含加價選項及單品備註的明細。
  const item = { menuItemId: meal.data.id, expectedUnitPrice: 60.25, choiceIds: [g.choices[0].id], quantity: 2, note: '醬另外放' };
  const requestId = randomUUID(); // 菜單更新後仍用於重試的識別碼。
  const { data: { order } } = await place(desk, [item], requestId); // 修改菜單前已成立的訂單。
  assert.equal(order.total_amount, 120.5);
  assert.equal((await admin('groups/' + g.id, { ...g, choices: [{ ...g.choices[0], price: 18 }] }, 'PUT')).status, 200);
  assert.equal((await place(desk, [item])).status, 409);
  assert.equal((await admin('menu/' + meal.data.id, { price: 55, name: '沙拉新版' }, 'PATCH')).status, 200);
  assert.equal((await place(desk, [item], requestId)).status, 200);
  /**
   * 逐端確認餐點和加價使用下單當時的資料。
   * @param line 要核對的歷史明細
   */
  const verify = line => {
    assert.equal(line.item_name_snapshot, '沙拉');
    assert.equal(line.item_note, '醬另外放');
    assert.equal(Number(line.base_price_snapshot), 50.1);
    assert.equal(Number(line.unit_price_snapshot), 60.25);
    assert.deepEqual(line.options_json, [{ groupId: g.id, groupName: '配菜', id: g.choices[0].id, name: '玉米', price: 10.15 }]);
  };
  verify((await api('/orders/active', undefined, 'GET', chef)).data.orders.find(/* 找出本次下單的餐點紀錄 */ o => o.id === order.id).items[0]);
  assert.equal((await status(order, 'PENDING', 'PREPARING', chef)).status, 200);
  assert.equal((await status(order, 'PREPARING', 'READY', chef)).status, 200);
  assert.equal((await status(order, 'READY', 'SERVED', cashier)).status, 200);
  // 外場看到的歷史帳單。
  const bill = (await api('/pos/tables', undefined, 'GET', cashier)).data.tables.find(/* 查找這次用餐的帳單 */ t => t.id === desk.id);
  verify(bill.orders[0].items[0]);
  // 按原始價格收款的結果。
  const paid = await api('/pos/tables/' + desk.id + '/checkout', {
    sessionToken: desk.sessionToken, orderIds: [order.id], expectedTotal: 120.5, amountPaid: 200, method: 'CASH',
  }, 'POST', cashier);
  assert.equal(paid.data.receipt.changeGiven, 79.5);
  verify(paid.data.receipt.items[0]);
  const report = (await admin('analytics')).data; // 付款後取得的老闆報表。
  assert.equal(report.kpi.totalRevenue, 120.5);
  assert.equal(report.modifierRevenue, 20.3);
  assert.equal(report.topItems[0].totalRevenue, 120.5);
  assert.equal(report.reconciliation.mismatchCount, 0);
  // 驗證歷史加價的匯出回應。
  const csv = await fetch(base + '/api/admin/analytics/export', { headers: { Authorization: 'Bearer ' + boss } });
  assert.match(await csv.text(), /120\.50,200\.00,79\.50,120\.50,0\.00,120\.50,100\.20,20\.30/);
});
