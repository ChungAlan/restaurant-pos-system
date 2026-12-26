import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { api, loginAs, startServer } from './environment.mjs';

let cashier, chef, boss;
before(async () => {
  await startServer();
  [cashier, chef, boss] = await Promise.all(['cashier', 'chef', 'boss'].map(loginAs));
});

const get = async (path, role = cashier) => (await api(path, undefined, 'GET', role)).data;

test('只有老闆可異動員工，權限即時撤銷，稽核保留身分且不洩漏密碼', async () => {
  const data = { username: 'new-hire', password: 'Welcome!123', displayName: '小春', role: 'CASHIER' };
  const save = (payload, token = boss) => api('/admin/staff', payload, 'POST', token);
  for (const token of [cashier, chef]) {
    assert.equal((await save(data, token)).status, 403);
    assert.equal((await api('/admin/staff', undefined, 'GET', token)).status, 403);
  }
  assert.equal((await save({ ...data, password: 'short' })).status, 400);
  const created = await save(data);
  assert.equal(created.status, 201);
  assert.equal((await save(data)).status, 409);
  const staff = () => get('/admin/staff', boss);
  const edit = (row, patch) => api('/admin/staff/' + row.id, {
    displayName: row.displayName, role: row.role, active: row.active, revision: row.revision, ...patch,
  }, 'PATCH', boss);
  const roster = await staff();
  const me = roster.users.find(u => u.username === 'boss');
  assert.equal((await edit(me, { active: false })).status, 409);
  const hire = roster.users.find(u => u.id === created.data.id);
  const login = (password = data.password) => api('/auth/login', { username: data.username, password });
  const original = (await login()).data.token;
  assert.equal((await api('/pos/tables', undefined, 'GET', original)).status, 200);
  assert.equal((await edit(hire, { role: 'KITCHEN', password: 'Changed-1234' })).status, 200);
  assert.equal((await api('/auth/me', undefined, 'GET', original)).status, 401);
  assert.equal((await edit(hire, { active: false })).status, 409);
  assert.equal((await login()).status, 401);
  const next = await login('Changed-1234');
  assert.equal(next.data.user.role, 'KITCHEN');
  assert.equal((await api('/pos/tables', undefined, 'GET', next.data.token)).status, 403);
  const find = async () => (await staff()).users.find(u => u.id === hire.id);
  assert.equal((await edit(await find(), { active: false })).status, 200);
  assert.equal((await login('Changed-1234')).status, 401);
  assert.equal((await edit(await find(), { active: true })).status, 200);
  assert.equal((await login('Changed-1234')).status, 200);
  const result = await staff();
  assert.equal(result.events.filter(e => e.actor === 'boss' && e.target === 'new-hire').length, 4);
  assert.doesNotMatch(JSON.stringify(result), /Welcome!123|Changed-1234|password|\$2[aby]\$/i);
});
