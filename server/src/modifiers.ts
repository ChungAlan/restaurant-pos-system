import { randomUUID } from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { OrderError, transaction, validMoney } from './orders.js';

interface Choice {
  id: string;
  name: string;
  price: number;
  available: boolean;
}

interface GroupInput {
  name: string;
  min: number;
  max: number;
  revision: number;
  choices: Choice[];
}

interface Group extends RowDataPacket, GroupInput {
  id: number;
}

function validateGroup(input: GroupInput, current?: Group) {
  const { name, min, max, choices } = input;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 50 ||
      !Array.isArray(choices) || !choices.length || choices.length > 24 ||
      !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 1 || min > max || max > choices.length) {
    throw new OrderError(400, '請填寫群組名稱與 1 至 24 個選項，確認最少及最多可選數量');
  }
  const names = new Set<string>();
  const normalized = choices.map(choice => {
    if (!choice || typeof choice.name !== 'string' || !choice.name.trim() || choice.name.trim().length > 50 ||
        names.has(choice.name.trim()) || !validMoney(choice.price) || typeof choice.available !== 'boolean') {
      throw new OrderError(400, '選項名稱需唯一且不超過 50 字，加價不得為負數，最多兩位小數');
    }
    const label = choice.name.trim();
    names.add(label);
    // 改名即換識別碼，避免舊購物車把同價的選項當成原本的配料。
    const keep = current?.name === name.trim() &&
      current.choices.some(old => old.id === choice.id && old.name === label);
    return { id: keep ? choice.id : randomUUID(), name: label, price: choice.price, available: choice.available };
  });
  return [name.trim(), min, max, JSON.stringify(normalized)];
}

const columns = 'id, name, min_choices AS min, max_choices AS max, revision, choices';

export function saveGroup(input: GroupInput, id?: number) {
  return transaction(async connection => {
    if (id === undefined) {
      const [created] = await connection.execute<ResultSetHeader>(
        'INSERT INTO modifier_groups (name, min_choices, max_choices, choices) VALUES (?, ?, ?, ?)',
        validateGroup(input)
      );
      return created.insertId;
    }
    const [rows] = await connection.query<Group[]>(
      `SELECT ${columns} FROM modifier_groups WHERE id = ? FOR UPDATE`, [id]
    );
    const current = rows[0];
    if (!current || input.revision !== current.revision) {
      throw new OrderError(409, '群組已變更，請重新開啟編輯');
    }
    await connection.execute(
      `UPDATE modifier_groups SET name = ?, min_choices = ?, max_choices = ?, choices = ?,
         revision = revision + 1 WHERE id = ?`, [...validateGroup(input, current), id]
    );
    return id;
  });
}

export async function linkGroups(connection: PoolConnection, itemId: number, ids: number[]) {
  if (!Array.isArray(ids) || ids.length > 12 || new Set(ids).size !== ids.length ||
      ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new OrderError(400, '每道餐點最多可套用 12 個不同群組');
  }
  if (ids.length) {
    const [groups] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM modifier_groups WHERE id IN (?) ORDER BY id FOR SHARE', [ids]
    );
    if (groups.length !== ids.length) {
      throw new OrderError(409, '群組已刪除，請重新選擇');
    }
  }
  await connection.execute('DELETE FROM menu_item_groups WHERE menu_item_id = ?', [itemId]);
  if (ids.length) {
    await connection.query(
      'INSERT INTO menu_item_groups (menu_item_id, group_id, sort_order) VALUES ?',
      [ids.map((id, i) => [itemId, id, i])]
    );
  }
}

// 讀取菜單時使用一致快照。送單時先鎖定餐點，再鎖使用中的群組，直至完成扣庫存及寫入快照。
export async function readGroups(connection: PoolConnection, itemIds: number[], mode: 'admin' | 'menu' | 'order') {
  const byItem = new Map<number, number[]>();
  if (itemIds.length) {
    const [links] = await connection.query<RowDataPacket[]>(
      'SELECT menu_item_id, group_id FROM menu_item_groups WHERE menu_item_id IN (?) ORDER BY menu_item_id, sort_order',
      [itemIds]
    );
    for (const link of links) {
      const ids = byItem.get(link.menu_item_id) ?? [];
      ids.push(link.group_id);
      byItem.set(link.menu_item_id, ids);
    }
  }
  const ids = [...new Set([...byItem.values()].flat())];
  if (mode !== 'admin' && !ids.length) {
    return { byItem, groups: [] };
  }
  const [groups] = await connection.query<Group[]>(
    `SELECT ${columns} FROM modifier_groups ${mode === 'admin' ? '' : 'WHERE id IN (?)'}
     ORDER BY id ${mode === 'order' ? 'FOR SHARE' : ''}`, mode === 'admin' ? [] : [ids]
  );
  return { byItem, groups };
}

export function selectedChoices(catalog: Awaited<ReturnType<typeof readGroups>>, itemId: number, ids: string[]) {
  const selected = new Set(ids);
  const result: Array<Pick<Choice, 'id' | 'name' | 'price'> & { groupId: number; groupName: string }> = [];
  for (const groupId of catalog.byItem.get(itemId) ?? []) {
    const group = catalog.groups.find(g => g.id === groupId);
    if (!group) {
      throw new OrderError(409, '餐點規格已更新，請重新確認');
    }
    const picked = group.choices.filter(c => c.available && selected.has(c.id));
    if (picked.length < group.min || picked.length > group.max) {
      throw new OrderError(409, `「${group.name}」請選擇 ${group.min} 至 ${group.max} 項可供應的選項`);
    }
    for (const { id, name, price } of picked) {
      result.push({ groupId, groupName: group.name, id, name, price });
    }
  }
  if (result.length !== ids.length) {
    throw new OrderError(409, '選項已停售或不適用此餐點，請重新選擇');
  }
  return result;
}
