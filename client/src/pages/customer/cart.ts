import type { CartItem, MenuItem, ModifierGroup, SelectedChoice } from '../../types';

/**
 * 將金額四捨五入成整數分，減少小數加總誤差。
 * @param amount 以元表示的數字或資料庫金額字串
 */
export function cents(amount: number | string) {
  return Math.round(Number(amount) * 100);
}

/**
 * 計算單份餐點含所有選項的價格，單位為分。
 * @param line 含餐點與所選規格的明細
 */
export function unitCents(line: Pick<CartItem, 'menuItem' | 'choices'>) {
  return line.choices.reduce(/* 從餐點底價逐項加上規格費用 */ (sum, option) => sum + cents(option.price), cents(line.menuItem.price));
}

/**
 * 建立合併依據，忽略選擇順序與份數並保留當時價格。
 * @param line 要辨識的購物車明細
 */
export function lineKey(line: CartItem) {
  return JSON.stringify([
    line.menuItem.id, line.menuItem.name, cents(line.menuItem.price),
    line.choices.map(/* 依編號與當時加價識別選項 */ c => [c.id, cents(c.price)]).sort(), line.note.trim(),
  ]);
}

/**
 * 在不修改原陣列的情況下新增、合併或替換明細。
 * @param cart 目前的購物車
 * @param line 已確認的新明細
 * @param replace 編輯前的原明細，新增時可省略
 */
export function putLine(cart: CartItem[], line: CartItem, replace?: CartItem) {
  const key = lineKey(line); // 新明細的合併依據。
  // 排除原行後仍相同的品項，存在時直接加總份數。
  const match = cart.find(/* 略過被替換的舊行 */ c => c !== replace && lineKey(c) === key);
  if (match) {
    return cart.filter(/* 排除編輯前的明細 */ c => c !== replace).map(/* 只累加符合合併條件的行 */ c =>
      c === match ? { ...line, quantity: c.quantity + line.quantity } : c);
  }
  return replace ? cart.map(/* 保留原行位置並替換內容 */ c => c === replace ? line : c) : [...cart, line];
}

/**
 * 按照餐點設定的順序取得規格群組。
 * @param item 目前的餐點
 * @param groups 完整規格清單
 */
export function itemGroups(item: MenuItem, groups: ModifierGroup[]) {
  return item.groupIds.flatMap(/* 按綁定順序展開規格 */ id => groups.filter(/* 比對群組編號 */ g => g.id === id));
}

/**
 * 找出仍可選的項目少於必選數量的第一個群組。
 * @param groups 餐點綁定的規格群組
 */
export function unavailableGroup(groups: ModifierGroup[]) {
  return groups.find(/* 檢查可售數是否不足 */ g => g.choices.filter(/* 只計算仍可選的項目 */ c => c.available).length < g.min);
}

/**
 * 依可購買的價差決定是否顯示起價。
 * 最低可購價格須包含必選規格，不把已停售的免費選項算進來。
 * @param item 提供基礎價格的餐點
 * @param groups 要計入起價的規格群組
 */
export function menuPrice(item: MenuItem, groups: ModifierGroup[]) {
  let min = cents(item.price);
  let max = min;
  // 逐組計算必選最低價與可選最高價。
  for (const group of groups) {
    // 可售選項的加價，由低至高排列，單位為分。
    const prices = group.choices.filter(/* 排除已停售的選項 */ c => c.available).map(/* 換成整數分 */ c => cents(c.price)).sort(/* 以數值由低至高排列 */ (a, b) => a - b);
    min += prices.slice(0, group.min).reduce(/* 加總最便宜的必選項目 */ (sum, price) => sum + price, 0);
    max += prices.slice(-group.max).reduce(/* 加總上限內最貴的選項 */ (sum, price) => sum + price, 0);
  }
  return `NT$ ${min / 100}${max > min ? ' 起' : ''}`;
}

/**
 * 檢查各組選擇上下限並保留選項名稱與價格。
 * @param groups 餐點的有效規格群組
 * @param ids 顧客選擇的選項編號
 */
export function selection(groups: ModifierGroup[], ids: string[]) {
  const choices: SelectedChoice[] = []; // 已驗證且要保留的選項快照。
  let valid = true;
  // 各群組分開檢查數量限制。
  for (const group of groups) {
    // 顧客選取且尚在供應的選項。
    const selected = group.choices.filter(/* 排除停售和未勾選的項目 */ c => c.available && ids.includes(c.id));
    if (selected.length < group.min || selected.length > group.max) {
      valid = false;
    }
    // 保留群組及選項當下的名稱與加價。
    for (const { id, price, name } of selected) {
      choices.push({ groupId: group.id, groupName: group.name, id, price, name });
    }
  }
  return { valid, choices };
}

/**
 * 判斷菜單更新後原始選擇是否需重新確認。
 * @param line 顧客加入購物車時的快照
 * @param item 最新版餐點資料
 * @param groups 最新版規格清單
 */
export function needsReview(line: CartItem, item: MenuItem, groups: ModifierGroup[]) {
  const active = itemGroups(item, groups); // 目前仍綁定於該餐點的規格。
  // 依最新規格重新核對原選擇的結果。
  const { choices, valid } = selection(active, line.choices.map(/* 取出舊快照的選項編號 */ c => c.id));
  return !valid || lineKey(line) !== lineKey({ ...line, menuItem: item, choices });
}
