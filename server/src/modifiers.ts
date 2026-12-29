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

/**
 * 驗證群組選取限制和選項唯一性，保留未改名的選項身分。
 * @param input 群組表單內容
 * @param current 編輯前的群組，新增時省略
 */
function validateGroup(input: GroupInput, current?: Group) {
  const { name, min, max, choices } = input; // 規格名稱、選擇上下限和選項內容。
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 50 ||
      !Array.isArray(choices) || !choices.length || choices.length > 24 ||
      !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 1 || min > max || max > choices.length) {
    throw new OrderError(400, '請填寫群組名稱與 1 至 24 個選項，確認最少及最多可選數量');
  }
  const names = new Set<string>(); // 檢查同一群組有無重複名稱。
  // 整理後可寫入的選項和穩定編號。
  const normalized = choices.map(/* 核對每個選項的名稱、價格和可用性 */ choice => {
    if (!choice || typeof choice.name !== 'string' || !choice.name.trim() || choice.name.trim().length > 50 ||
        names.has(choice.name.trim()) || !validMoney(choice.price) || typeof choice.available !== 'boolean') {
      throw new OrderError(400, '選項名稱需唯一且不超過 50 字，加價不得為負數，最多兩位小數');
    }
    const label = choice.name.trim(); // 去除頭尾空白的選項名稱。
    names.add(label);
    // 群組和選項名稱都相符才沿用編號，避免改名後把舊購物車的選擇誤套到同價新配料。
    const keep = current?.name === name.trim() &&
      current.choices.some(/* 依原編號及原名稱確認同一選項 */ old => old.id === choice.id && old.name === label);
    return { id: keep ? choice.id : randomUUID(), name: label, price: choice.price, available: choice.available };
  });
  return [name.trim(), min, max, JSON.stringify(normalized)];
}

// 統一資料庫欄位和前端規格命名的投影欄位。
const columns = 'id, name, min_choices AS min, max_choices AS max, revision, choices';

/**
 * 建立或更新規格群組並檢查編輯版本。
 * @param input 群組名稱、上下限和選項
 * @param id 既有群組編號，新增時省略
 */
export function saveGroup(input: GroupInput, id?: number) {
  return transaction(/* 新增群組或鎖定舊版後更新 */ async connection => {
    if (id === undefined) {
      // 新增群組的編號來源。
      const [created] = await connection.execute<ResultSetHeader>(
        'INSERT INTO modifier_groups (name, min_choices, max_choices, choices) VALUES (?, ?, ?, ?)',
        validateGroup(input)
      );
      return created.insertId;
    }
    // 鎖定後的群組內容。
    const [rows] = await connection.query<Group[]>(
      `SELECT ${columns} FROM modifier_groups WHERE id = ? FOR UPDATE`, [id]
    );
    const current = rows[0]; // 用來比對表單版本及既有選項的資料。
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

/**
 * 驗證群組存在後按指定順序重建綁定。
 * @param connection 餐點寫入交易連線
 * @param itemId 要設定規格的餐點編號
 * @param ids 依畫面順序排列的群組編號
 */
export async function linkGroups(connection: PoolConnection, itemId: number, ids: number[]) {
  if (!Array.isArray(ids) || ids.length > 12 || new Set(ids).size !== ids.length ||
      ids.some(/* 檢查編號是否為安全整數 */ id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new OrderError(400, '每道餐點最多可套用 12 個不同群組');
  }
  if (ids.length) {
    // 驗證欲綁定的群組均存在。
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
      [ids.map(/* 用陣列索引保存顯示順序 */ (id, i) => [itemId, id, i])]
    );
  }
}

/**
 * 依用途取得規格內容及其餐點關聯。
 * 讀取菜單時使用一致快照。送單時先鎖定餐點，再鎖使用中的群組，直至完成扣庫存及寫入快照。
 * @param connection 菜單或下單交易連線
 * @param itemIds 要查詢的餐點編號
 * @param mode 區分後台、顧客查詢及下單鎖定需求
 */
export async function readGroups(connection: PoolConnection, itemIds: number[], mode: 'admin' | 'menu' | 'order') {
  const byItem = new Map<number, number[]>(); // 依餐點保存群組顯示順序。
  if (itemIds.length) {
    // 餐點和群組的關聯資料。
    const [links] = await connection.query<RowDataPacket[]>(
      'SELECT menu_item_id, group_id FROM menu_item_groups WHERE menu_item_id IN (?) ORDER BY menu_item_id, sort_order',
      [itemIds]
    );
    // 逐筆依順序整理關聯。
    for (const link of links) {
      const ids = byItem.get(link.menu_item_id) ?? []; // 目前餐點已有的群組編號。
      ids.push(link.group_id);
      byItem.set(link.menu_item_id, ids);
    }
  }
  const ids = [...new Set([...byItem.values()].flat())]; // 跨餐點去除重複的群組編號。
  if (mode !== 'admin' && !ids.length) {
    return { byItem, groups: [] };
  }
  // 查詢情境需要的完整群組資訊。
  const [groups] = await connection.query<Group[]>(
    `SELECT ${columns} FROM modifier_groups ${mode === 'admin' ? '' : 'WHERE id IN (?)'}
     ORDER BY id ${mode === 'order' ? 'FOR SHARE' : ''}`, mode === 'admin' ? [] : [ids]
  );
  return { byItem, groups };
}

/**
 * 逐組核對可選數量與供應狀態，產生可留存的下單快照。
 * @param catalog 後端讀出的規格與綁定資料
 * @param itemId 本行對應的餐點編號
 * @param ids 顧客傳入的選項編號
 */
export function selectedChoices(catalog: Awaited<ReturnType<typeof readGroups>>, itemId: number, ids: string[]) {
  const selected = new Set(ids); // 仍待核對歸屬的選項編號。
  // 通過驗證的群組與選項快照。
  const result: Array<Pick<Choice, 'id' | 'name' | 'price'> & { groupId: number; groupName: string }> = [];
  // 按餐點綁定順序逐組驗證。
  for (const groupId of catalog.byItem.get(itemId) ?? []) {
    // 目前群組的選取上下限及可售內容。
    const group = catalog.groups.find(/* 依群組編號查找規格 */ g => g.id === groupId);
    if (!group) {
      throw new OrderError(409, '餐點規格已更新，請重新確認');
    }
    // 此組仍可供應且被選中的選項。
    const picked = group.choices.filter(/* 只接受仍在供應的已選項目 */ c => c.available && selected.has(c.id));
    if (picked.length < group.min || picked.length > group.max) {
      throw new OrderError(409, `「${group.name}」請選擇 ${group.min} 至 ${group.max} 項可供應的選項`);
    }
    // 取用後端選項名稱與加價，避免採信客戶端價格。
    for (const { id, name, price } of picked) {
      result.push({ groupId, groupName: group.name, id, name, price });
    }
  }
  if (result.length !== ids.length) {
    throw new OrderError(409, '選項已停售或不適用此餐點，請重新選擇');
  }
  return result;
}
