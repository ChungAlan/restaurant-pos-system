import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { scanTable } from './scan.mjs';

/**
 * 依無障礙名稱定位按鈕。
 * @param page 要操作的瀏覽器頁面或區塊
 * @param name 完整按鈕名稱或比對規則
 */
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
/**
 * 等待指定文字出現在畫面上。
 * @param page 要核對的頁面或區塊
 * @param name 預期的完整文字
 */
const visible = (page, name) => page.getByText(name, { exact: true }).waitFor();

/** 用 open 建立不同裝置頁面、login 登入員工，驗證分站製作、庫存和逐項送達。 */
export async function kitchenWorkflow({ open, login }) {
  const pos = await open('/pos'); // 收銀員的外場工作台。
  await login(pos, 'cashier');
  await button(pos, /B2/).click();
  const customer = await open(await scanTable(pos, 'B2'), true); // 掃描第一桌 QR Code 的手機頁面。
  await pos.getByLabel('用餐人數', { exact: true }).fill('3');
  await button(pos, '開桌').click();
  await visible(customer, '3 人用餐');
  await pos.getByLabel('用餐人數', { exact: true }).fill('4');
  await button(pos, '更新人數').click();
  await visible(customer, '4 人用餐');
  await button(customer, '呼叫服務員').click();
  await customer.getByLabel('服務備註').fill('四杯，謝謝');
  await button(customer, '送出加水需求').click();
  const queue = pos.getByRole('region', { name: '外場待辦' }); // 定位外場呼叫和送餐任務的區塊。
  await queue.getByText('四杯，謝謝').waitFor();
  await pos.reload();
  await button(pos, /B2/).click();
  await button(queue, '接手').click();
  await visible(customer, '處理中');
  await button(queue, '完成服務').click();
  await visible(customer, '已完成');
  await button(customer, '送出餐具需求').click();
  await button(customer, '撤回').click();
  await visible(customer, '已撤回');
  await button(customer, '關閉服務').click();
  const fry = await open('/kitchen'); // 測試切換與重整炸物站的看板。
  await login(fry, 'chef');
  await button(fry, '炸台').click();
  await fry.waitForURL(/* 確認站別已寫入網址 */ url => url.searchParams.get('station') === 'FRY');
  await fry.reload();
  await visible(fry, '即時連線中');
  assert.equal(await button(fry, '炸台').getAttribute('aria-pressed'), 'true');
  const drinks = await open('/kitchen?station=DRINK', true); // 直接從網址進入的飲料站看板。
  await login(drinks, 'chef');
  await visible(drinks, '即時連線中');
  await button(customer, '加入 松露薯條').click();
  await button(customer, '加入 莊園美式咖啡').click();
  await button(customer, /查看購物車/).click();
  await button(drinks, '售完控管').click();
  await button(drinks, '標記售完 莊園美式咖啡').click();
  await customer.getByRole('alert').filter({ hasText: '莊園美式咖啡' }).waitFor();
  const submit = button(customer, '確認送出訂單'); // 送出本次餐點的確認按鈕。
  assert.ok(await submit.isDisabled());
  await button(drinks, '恢復供應 莊園美式咖啡').click();
  await submit.click();
  await visible(customer, '本桌未結帳 NT$ 210');
  await button(drinks, '訂單看板').click();
  await visible(fry, '松露薯條');
  await visible(drinks, '莊園美式咖啡');
  // 只推進炸台的瀏覽器時間，MySQL 的訂單及結帳時間維持原值。
  await fry.clock.setFixedTime(new Date(Date.now() + 11 * 60_000));
  await fry.getByText(/^逾時 /).waitFor();
  await fry.clock.setFixedTime(new Date());
  assert.equal(await fry.getByText('莊園美式咖啡').count(), 0);
  assert.equal(await drinks.getByText('松露薯條').count(), 0);
  assert.ok(await drinks.locator('html').evaluate(/* 檢查窄螢幕是否橫向溢出 */ root => root.scrollWidth <= root.clientWidth));

  await button(pos, /A2/).click();
  const other = await open(await scanTable(pos, 'A2'), true); // 第二桌的獨立點餐頁面。
  await button(other, '加入 莊園美式咖啡').click();
  await button(other, /查看購物車/).click();
  await button(other, '確認送出訂單').click();
  await button(drinks, '備餐彙總').click();
  await visible(drinks, '待做 2 份');
  await drinks.getByLabel('搜尋桌號或餐點').fill('A2');
  await visible(drinks, '待做 1 份');
  await visible(drinks, 'A2 × 1');
  assert.equal(await drinks.getByText('B2 × 1').count(), 0);
  await drinks.getByLabel('搜尋桌號或餐點').fill('');
  await visible(drinks, '待做 2 份');
  // 接受測試中的確認對話框。
  pos.once('dialog', dialog => dialog.accept());
  await button(pos, '取消整單').click();
  await visible(other, '已取消');
  await visible(drinks, '待做 1 份');
  await button(pos, /完成清桌/).click();
  await visible(other, '無法進入點餐');
  await button(pos, /B2/).click();
  await button(drinks, '訂單看板').click();

  await button(fry, '開始製作').click();
  await visible(customer, '廚房製作中');
  await button(fry, /製作完成/).click();
  await visible(fry, '等待外場確認送餐');
  assert.equal(await fry.getByText(/^逾時 /).count(), 0);
  // 分別核對外場與顧客看到的進度。
  for (const page of [pos, customer]) {
    await visible(page, '已備妥 1 / 2 份');
  }
  assert.equal(await button(pos, '確認送餐').count(), 0);
  await button(queue, '送餐 松露薯條').click();
  await visible(customer, '已送達 1 / 2 份');
  await fry.getByText('松露薯條').waitFor({ state: 'hidden' });
  // 顧客和炸台的更新可能先到，等外場也顯示這一份已送達，再核對整單操作限制。
  await visible(pos, '已送達 1 / 2 份');
  assert.equal(await button(pos, '取消整單').count(), 0);
  assert.ok(await button(pos, '所有餐點上菜後即可結帳').isDisabled());
  // 模擬慢速連線，保留真實 PATCH。確認寫入與看板同步成功，再驗證重整後的狀態。
  await drinks.route('**/api/orders/*/items/*/status', /* 控制進度請求送達後端的時機 */ async route => {
    await delay(350);
    await route.continue();
  }, { times: 1 });
  // 飲料站開始製作的實際 API 回應。
  const [started] = await Promise.all([
    drinks.waitForResponse(/* 鎖定開始製作的狀態更新回應 */ res => res.request().method() === 'PATCH' && res.url().endsWith('/status')),
    button(drinks, '開始製作').click(),
  ]);
  assert.equal(started.status(), 200);
  const timer = drinks.getByText(/製作中 · \d+ 分 \d+ 秒/); // 顯示製作分鐘和秒數的計時文字。
  await timer.waitFor();
  await drinks.reload();
  await visible(drinks, '即時連線中');
  assert.equal(await button(drinks, '飲料站').getAttribute('aria-pressed'), 'true');
  await timer.waitFor();
  await button(drinks, /製作完成/).click();
  await visible(drinks, '等待外場確認送餐');
  await visible(customer, '製作完成待出餐');
  await button(pos, '確認送餐').click();
  await button(customer, '呼叫服務員').click();
  await button(customer, '送出結帳需求').click();
  await visible(queue, '協助結帳');
  await pos.getByPlaceholder('至少 210').fill('250');
  // 接受結帳確認。
  pos.once('dialog', dialog => dialog.accept());
  await button(pos, /確認結帳/).click();
  await visible(pos, '結帳完成收據（合併 1 筆訂單）');
  await visible(pos, 'NT$ 40');
  await button(pos, /完成清桌/).click();
  await visible(customer, '無法進入點餐');
}
