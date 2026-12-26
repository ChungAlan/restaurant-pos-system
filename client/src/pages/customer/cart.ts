import type { CartItem, MenuItem, ModifierGroup, SelectedChoice } from '../../types';

export function cents(amount: number | string) {
  return Math.round(Number(amount) * 100);
}

export function unitCents(line: Pick<CartItem, 'menuItem' | 'choices'>) {
  return line.choices.reduce((sum, option) => sum + cents(option.price), cents(line.menuItem.price));
}

export function lineKey(line: CartItem) {
  return JSON.stringify([
    line.menuItem.id, line.menuItem.name, cents(line.menuItem.price),
    line.choices.map(c => [c.id, cents(c.price)]).sort(), line.note.trim(),
  ]);
}

export function putLine(cart: CartItem[], line: CartItem, replace?: CartItem) {
  const key = lineKey(line);
  const match = cart.find(c => c !== replace && lineKey(c) === key);
  if (match) {
    return cart.filter(c => c !== replace).map(c =>
      c === match ? { ...line, quantity: c.quantity + line.quantity } : c);
  }
  return replace ? cart.map(c => c === replace ? line : c) : [...cart, line];
}

export function itemGroups(item: MenuItem, groups: ModifierGroup[]) {
  return item.groupIds.flatMap(id => groups.filter(g => g.id === id));
}

export function unavailableGroup(groups: ModifierGroup[]) {
  return groups.find(g => g.choices.filter(c => c.available).length < g.min);
}

// 最低可購價格須包含必選規格，不把已停售的免費選項算進來。
export function menuPrice(item: MenuItem, groups: ModifierGroup[]) {
  let min = cents(item.price);
  let max = min;
  for (const group of groups) {
    const prices = group.choices.filter(c => c.available).map(c => cents(c.price)).sort((a, b) => a - b);
    min += prices.slice(0, group.min).reduce((sum, price) => sum + price, 0);
    max += prices.slice(-group.max).reduce((sum, price) => sum + price, 0);
  }
  return `NT$ ${min / 100}${max > min ? ' 起' : ''}`;
}

export function selection(groups: ModifierGroup[], ids: string[]) {
  const choices: SelectedChoice[] = [];
  let valid = true;
  for (const group of groups) {
    const selected = group.choices.filter(c => c.available && ids.includes(c.id));
    if (selected.length < group.min || selected.length > group.max) {
      valid = false;
    }
    for (const { id, price, name } of selected) {
      choices.push({ groupId: group.id, groupName: group.name, id, price, name });
    }
  }
  return { valid, choices };
}

export function needsReview(line: CartItem, item: MenuItem, groups: ModifierGroup[]) {
  const active = itemGroups(item, groups);
  const { choices, valid } = selection(active, line.choices.map(c => c.id));
  return !valid || lineKey(line) !== lineKey({ ...line, menuItem: item, choices });
}
