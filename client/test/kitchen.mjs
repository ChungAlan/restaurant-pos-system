import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { scanTable } from './scan.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const visible = (page, name) => page.getByText(name, { exact: true }).waitFor();

export async function kitchenWorkflow({ open, login }) {
  const pos = await open('/pos');
  await login(pos, 'cashier');
  await button(pos, /B2/).click();
  const customer = await open(await scanTable(pos, 'B2'), true);
  await pos.getByLabel('用餐人數', { exact: true }).fill('3');
  await button(pos, '開桌').click();
  await visible(customer, '3 人用餐');
  await pos.getByLabel('用餐人數', { exact: true }).fill('4');
  await button(pos, '更新人數').click();
  await visible(customer, '4 人用餐');
  await button(customer, '呼叫服務員').click();
  await customer.getByLabel('服務備註').fill('四杯，謝謝');
  await button(customer, '送出加水需求').click();
  const queue = pos.getByRole('region', { name: '外場待辦' });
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
  const fry = await open('/kitchen');
  await login(fry, 'chef');
  await button(fry, '炸台').click();
  await fry.waitForURL(url => url.searchParams.get('station') === 'FRY');
  await fry.reload();
  await visible(fry, '即時連線中');
  assert.equal(await button(fry, '炸台').getAttribute('aria-pressed'), 'true');
  const drinks = await open('/kitchen?station=DRINK', true);
  await login(drinks, 'chef');
  await visible(drinks, '即時連線中');
  await button(customer, '加入 松露薯條').click();
  await button(customer, '加入 莊園美式咖啡').click();
  await button(customer, /查看購物車/).click();
  await button(drinks, '售完控管').click();
  await button(drinks, '標記售完 莊園美式咖啡').click();
  await customer.getByRole('alert').filter({ hasText: '莊園美式咖啡' }).waitFor();
  const submit = button(customer, '確認送出訂單');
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
  assert.ok(await drinks.locator('html').evaluate(root => root.scrollWidth <= root.clientWidth));

  await button(pos, /A2/).click();
  const other = await open(await scanTable(pos, 'A2'), true);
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
  for (const page of [pos, customer]) {
    await visible(page, '已備妥 1 / 2 份');
  }
  assert.equal(await button(pos, '確認送餐').count(), 0);
  await button(queue, '送餐 松露薯條').click();
  await visible(customer, '已送達 1 / 2 份');
  await fry.getByText('松露薯條').waitFor({ state: 'hidden' });
  assert.equal(await button(pos, '取消整單').count(), 0);
  assert.ok(await button(pos, '所有餐點上菜後即可結帳').isDisabled());
  // 模擬慢速連線，保留真實 PATCH。確認寫入與看板同步成功，再驗證重整後的狀態。
  await drinks.route('**/api/orders/*/items/*/status', async route => {
    await delay(350);
    await route.continue();
  }, { times: 1 });
  const [started] = await Promise.all([
    drinks.waitForResponse(res => res.request().method() === 'PATCH' && res.url().endsWith('/status')),
    button(drinks, '開始製作').click(),
  ]);
  assert.equal(started.status(), 200);
  const timer = drinks.getByText(/製作中 · \d+ 分 \d+ 秒/);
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
  pos.once('dialog', dialog => dialog.accept());
  await button(pos, /確認結帳/).click();
  await visible(pos, '結帳完成收據（合併 1 筆訂單）');
  await visible(pos, 'NT$ 40');
  await button(pos, /完成清桌/).click();
  await visible(customer, '無法進入點餐');
}
