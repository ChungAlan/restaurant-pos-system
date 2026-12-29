import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

/**
 * 依無障礙名稱定位按鈕。
 * @param page 要操作的瀏覽器頁面或區塊
 * @param name 完整按鈕名稱或比對規則
 */
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
/**
 * 依表單標籤找出輸入控制項。
 * @param page 要查找的頁面或區塊
 * @param name 完整的欄位標籤
 */
const label = (page, name) => page.getByLabel(name, { exact: true });
/**
 * 等待指定文字出現在畫面上。
 * @param page 要核對的頁面或區塊
 * @param name 預期的完整文字
 */
const visible = (page, name) => page.getByText(name, { exact: true }).waitFor();

/**
 * 透過後台建立可供點餐的規格群組。
 * @param admin 老闆工作台
 * @param name 規格名稱
 * @param min 至少要選幾項
 * @param max 最多可選幾項
 * @param choices 依序提供選項名稱、加價與是否供應
 */
async function addGroup(admin, name, min, max, choices) {
  await label(admin, '群組名稱').fill(name);
  await label(admin, '最少選幾項').fill(String(min));
  await label(admin, '最多選幾項').fill(String(max));
  // 依顯示順序輸入選項，省略供應狀態時視為可售。
  for (const [i, [text, price, available = true]] of choices.entries()) {
    if (i) {
      await button(admin, '新增選項').click();
    }
    await label(admin, '選項名稱 ' + (i + 1)).fill(text);
    await label(admin, '選項加價 ' + (i + 1)).fill(String(price));
    if (!available) {
      await label(admin, '供應選項 ' + (i + 1)).uncheck();
    }
  }
  await button(admin, '建立群組').click();
  await button(admin, '編輯群組 ' + name).waitFor();
}

/**
 * 建立客製飲品、綁定規格並驗證菜單維護。
 * @param admin 已登入的老闆頁面
 */
export async function setupMenu(admin) {
  await button(admin, /菜單與庫存/).click();
  await button(admin, '分類管理').click();
  await label(admin, '分類名稱').fill('特調');
  await label(admin, '排列順序').fill('0');
  await button(admin, '新增分類').click();
  await button(admin, '編輯分類 特調').click();
  await label(admin, '分類名稱').fill('夏日特調');
  await button(admin, '儲存分類').click();
  await button(admin, '編輯分類 夏日特調').waitFor();
  await button(admin, '客製群組').click();
  await addGroup(admin, '茶底', 1, 1, [['青茶', 0, false], ['烏龍', 5]]);
  await addGroup(admin, '配料', 0, 2, [['珍珠', 10.25], ['椰果', 5], ['仙草', 15]]);
  await button(admin, '餐點管理').click();
  await label(admin, '餐點分類').selectOption({ label: '夏日特調' });
  await label(admin, '廚房工作站').selectOption('DRINK');
  await label(admin, '餐點名稱').fill('夏季奶茶');
  await label(admin, '售價').fill('60');
  await label(admin, '限量庫存').fill('3');
  await label(admin, '餐點標籤').fill('人氣、期間限定');
  await label(admin, '餐點照片').setInputFiles(fileURLToPath(new URL('../src/assets/hero.png', import.meta.url)));
  // 依序勾選新品要套用的群組。
  for (const name of ['茶底', '配料']) {
    await label(admin, name).check();
  }
  await button(admin, '上架新餐點').click();
  await button(admin, '編輯餐點 夏季奶茶').click();
  assert.equal(await label(admin, '廚房工作站').inputValue(), 'DRINK');
  await label(admin, '餐點名稱').fill('限定奶茶');
  await button(admin, '儲存餐點').click();
  await button(admin, '編輯餐點 限定奶茶').waitFor();
  await label(admin, '搜尋餐點').fill('期間限定');
  await visible(admin, '限定奶茶');
  assert.equal(await button(admin, '編輯餐點 松露薯條').count(), 0);
  await button(admin, '下架 限定奶茶').click();
  await button(admin, '重新上架 限定奶茶').click();
  await button(admin, '下架 限定奶茶').waitFor();
}

/**
 * 驗證選規格、購物車編輯及調價後重新確認。
 * @param customer 手機點餐頁
 * @param admin 負責修改菜單的老闆頁面
 */
export async function orderCustomTea(customer, admin) {
  await button(customer, '夏日特調').click();
  await label(customer, '搜尋菜單').fill('人氣');
  await visible(customer, '限定奶茶');
  await visible(customer, 'NT$ 65 起');
  const photo = customer.getByRole('img', { name: '限定奶茶' }); // 驗證實際圖片能解碼的元素。
  await photo.evaluate(/* 確認照片可以完整解碼 */ img => img.decode());
  assert.equal(await button(customer, '加入 松露薯條').count(), 0);
  const customize = button(customer, '選擇規格 限定奶茶'); // 開啟奶茶客製視窗的按鈕。
  await customize.click();
  const detail = customer.getByRole('dialog', { name: '限定奶茶' }); // 調整單品選項和數量的區塊。
  assert.ok(await button(detail, /加入購物車/).isDisabled());
  assert.ok(await label(detail, '青茶').isDisabled());
  await label(detail, '烏龍').check();
  await label(detail, '珍珠').check();
  await label(detail, '椰果').check();
  assert.ok(await label(detail, '仙草').isDisabled());
  await label(detail, '單品備註').fill('珍珠另外裝');
  await button(detail, '增加份數').click();
  await button(detail, /加入購物車.*160\.5/).click();
  await button(admin, '客製群組').click();
  await button(admin, '編輯群組 茶底').click();
  await label(admin, '供應選項 1').check();
  await button(admin, '儲存群組').click();
  await visible(customer, 'NT$ 60 起');
  await customize.click();
  await label(detail, '青茶').check();
  await button(detail, /加入購物車.*60/).click();
  await button(customer, /查看購物車.*220\.5/).click();
  const cart = customer.getByRole('dialog', { name: /確認餐點/ }); // 檢查合併與重新計價結果的區塊。
  const edit = button(cart, '編輯 限定奶茶'); // 回到原規格選擇畫面的操作。
  assert.equal(await edit.count(), 2);
  await edit.last().click();
  await label(detail, '椰果').check();
  await label(detail, '單品備註').fill('不要吸管');
  await button(detail, /儲存變更.*65/).click();
  await visible(cart, 'NT$ 225.5');
  assert.ok(await button(cart, '增加 限定奶茶').first().isDisabled());

  // 老闆在顧客確認前調價，必須重新核對受影響的那一行。
  await button(admin, '客製群組').click();
  await button(admin, '編輯群組 配料').click();
  await label(admin, '選項加價 1').fill('11.5');
  await button(admin, '儲存群組').click();
  await cart.getByText(/規格或售價已更新/).waitFor();
  assert.ok(await button(cart, '確認送出訂單').isDisabled());
  await edit.first().click();
  await button(detail, /儲存變更.*163/).click();
  await visible(cart, 'NT$ 228');
  await label(cart, '整筆訂單備註').fill('一起上桌');
  assert.ok(await customer.locator('html').evaluate(/* 量測手機頁面橫向溢位 */ root => root.scrollWidth <= root.clientWidth));
  // 真正建單，但讓手機收不到第一次回應。重整後核對同一筆，不把購物車加總兩次。
  await customer.route('**/api/orders', /* 模擬後端已接單但手機沒有收到結果 */ async route => {
    const response = await route.fetch(); // 已經到達後端的下單結果。
    assert.equal(response.status(), 201);
    await route.abort('failed');
  }, { times: 1 });
  await button(cart, '確認送出訂單').click();
  await button(cart, '重試同一筆訂單').waitFor();
  await customer.reload();
  await button(cart, '重試同一筆訂單').waitFor();
  assert.equal(await cart.getByText(/含本次 NT/).count(), 0);
  await button(cart, '重試同一筆訂單').click();
  await visible(customer, '已點紀錄 (1)');
  await visible(customer, '等待接單');
  await visible(customer, '本桌未結帳 NT$ 228');
  await customer.getByText(/珍珠另外裝/).waitFor();
}

/** 由 kitchen 出餐、pos 收款，再對照 customer 明細和 admin 報表。 */
export async function finishTea({ admin, customer, kitchen, pos }) {
  await button(kitchen, '備餐彙總').click();
  // 廚房看板上對應的餐點區塊。
  const prep = kitchen.getByRole('article').filter({ hasText: '限定奶茶' });
  await visible(prep.filter({ hasText: '珍珠另外裝' }), '待做 2 份');
  assert.equal(await prep.count(), 2);
  await visible(prep.filter({ hasText: '不要吸管' }), '待做 1 份');
  await button(kitchen, '訂單看板').click();
  await visible(kitchen, '茶底・烏龍');
  await visible(kitchen, '配料・珍珠');
  await visible(kitchen, '單品備註・珍珠另外裝');
  await visible(kitchen, '單品備註・不要吸管');
  await kitchen.getByText(/一起上桌/).waitFor();
  await button(kitchen, '整單開始製作').click();
  await visible(customer, '廚房製作中');
  await button(kitchen, '整單製作完成').click();
  await visible(pos, '配料・珍珠 +NT$ 11.5');
  await visible(pos, '原價 NT$ 60 · 每份 NT$ 81.5');
  await button(pos, '確認送餐').click();
  await button(admin, '營運報表').click();
  await pos.getByPlaceholder('至少 228').fill('300');
  await button(pos, /確認結帳/).click({ trial: true });
  // 桌況重抓比收據晚到，仍應立即移除已結清的帳單及點餐碼。
  const refresh = Promise.withResolvers(); // 暫停桌況同步以驗證收款後的即時畫面。
  await pos.route('**/api/pos/tables', /* 延後桌況回應以檢查結帳畫面 */ async route => {
    await refresh.promise;
    await route.continue();
  });
  try {
    // 確認本次收款。
    pos.once('dialog', dialog => dialog.accept());
    await button(pos, /確認結帳/).click();
    await visible(pos, '結帳完成收據（合併 1 筆訂單）');
    assert.equal(await button(pos, '顯示點餐碼').count(), 0);
    assert.equal(await button(pos, /確認結帳/).count(), 0);
    await visible(pos, '配料・珍珠 +NT$ 11.5');
    await visible(pos, 'NT$ 163');
    await visible(pos, 'NT$ 72');
  } finally {
    refresh.resolve();
  }
  await visible(customer, '本桌已結帳，感謝您的光臨！目前僅供查看。');
  await visible(admin, '含客製加價 NT$ 48');
  await admin.getByText('查看每日明細').click();
  // 每日營業統計的資料列。
  const rows = admin.getByRole('table', { name: '每日明細' }).locator('tbody tr');
  const amounts = await rows.locator('td:last-child').allTextContents(); // 逐日營收欄的顯示文字。
  assert.equal(amounts.reduce(/* 移除幣別格式後加總逐日營收 */ (sum, text) => sum + Number(text.replace(/[^\d.]/g, '')), 0), 578);
  // 按下匯出後收到的下載事件。
  const [download] = await Promise.all([admin.waitForEvent('download'), button(admin, /匯出營收明細/).click()]);
  const csv = await readFile(await download.path(), 'utf8'); // 實際下載檔案的文字內容。
  assert.match(csv, /,餐點原價小計,客製加價小計/);
  assert.match(csv, /,228\.00,300\.00,72\.00,228\.00,0\.00,228\.00,180\.00,48\.00/);
  await button(pos, /完成清桌/).click();
  await visible(customer, '無法進入點餐');
}
