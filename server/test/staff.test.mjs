import { before, test } from 'node:test';
import assert from 'node:assert/strict';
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

// 檢查員工換職、停權、密碼異動和舊登入撤銷。
test('只有老闆可異動員工，權限即時撤銷，稽核保留身分且不洩漏密碼', async () => {
  // 測試用的新進收銀員帳號。
  const data = { username: 'new-hire', password: 'Welcome!123', displayName: '小春', role: 'CASHIER' };
  /**
   * 模擬新增員工及職務限制。
   * @param payload 新帳號資料
   * @param token 發送請求的員工憑證
   */
  const save = (payload, token = boss) => api('/admin/staff', payload, 'POST', token);
  // 逐一檢查未獲授權的身分。
  for (const token of [cashier, chef]) {
    assert.equal((await save(data, token)).status, 403);
    assert.equal((await api('/admin/staff', undefined, 'GET', token)).status, 403);
  }
  assert.equal((await save({ ...data, password: 'short' })).status, 400);
  const created = await save(data); // 新帳號成功建立的結果。
  assert.equal(created.status, 201);
  assert.equal((await save(data)).status, 409);
  /** 以管理員身分讀取帳號清單及稽核紀錄。 */
  const staff = () => get('/admin/staff', boss);
  /**
   * 以原帳號版本更新欄位。
   * @param row 修改前的員工快照
   * @param patch 要覆寫的欄位
   */
  const edit = (row, patch) => api('/admin/staff/' + row.id, {
    displayName: row.displayName, role: row.role, active: row.active, revision: row.revision, ...patch,
  }, 'PATCH', boss);
  const roster = await staff(); // 用來核對管理員和新進員工的清單。
  // 當前管理員本人，用來驗證自我停權限制。
  const me = roster.users.find(/* 依帳號找出目前管理員 */ u => u.username === 'boss');
  assert.equal((await edit(me, { active: false })).status, 409);
  // 後續測試換職與停權的新進員工。
  const hire = roster.users.find(/* 依新增結果找到新員工 */ u => u.id === created.data.id);
  /**
   * 驗證新員工能否登入。
   * @param password 測試密碼，預設使用新建時的密碼
   */
  const login = (password = data.password) => api('/auth/login', { username: data.username, password });
  const original = (await login()).data.token; // 換職前取得的收銀員憑證。
  assert.equal((await api('/pos/tables', undefined, 'GET', original)).status, 200);
  assert.equal((await edit(hire, { role: 'KITCHEN', password: 'Changed-1234' })).status, 200);
  assert.equal((await api('/auth/me', undefined, 'GET', original)).status, 401);
  assert.equal((await edit(hire, { active: false })).status, 409);
  assert.equal((await login()).status, 401);
  const next = await login('Changed-1234'); // 以新密碼登入後的身分。
  assert.equal(next.data.user.role, 'KITCHEN');
  assert.equal((await api('/pos/tables', undefined, 'GET', next.data.token)).status, 403);
  /** 重新取得新員工最新的狀態和版本。 */
  const find = async () => (await staff()).users.find(/* 依固定編號重新找出新員工 */ u => u.id === hire.id);
  assert.equal((await edit(await find(), { active: false })).status, 200);
  assert.equal((await login('Changed-1234')).status, 401);
  assert.equal((await edit(await find(), { active: true })).status, 200);
  assert.equal((await login('Changed-1234')).status, 200);
  const result = await staff(); // 供核對稽核筆數及敏感資料遮蔽的回應。
  assert.equal(result.events.filter(/* 只計算管理員對測試帳號的操作 */ e => e.actor === 'boss' && e.target === 'new-hire').length, 4);
  assert.doesNotMatch(JSON.stringify(result), /Welcome!123|Changed-1234|password|\$2[aby]\$/i);
});
