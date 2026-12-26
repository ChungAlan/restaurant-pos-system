import { useState } from 'react';
import { Plus, Search } from 'lucide-react';
import type { MenuData, MenuItem } from '../../types';
import { matchesMenu } from '../../lib/menu';
import { itemGroups, menuPrice, unavailableGroup } from './cart';

interface Props {
  menu: MenuData;
  readOnly: boolean;
  quantities: Map<number, number>;
  open: (item: MenuItem) => void;
  add: (item: MenuItem) => void;
}

export default function DishList({ menu, readOnly, quantities, open, add }: Props) {
  const [selected, setSelected] = useState(0);
  const [query, setQuery] = useState('');
  const [tag, setTag] = useState('');
  const tags = [...new Set(menu.items.flatMap(item => item.tags))];
  const category = menu.categories.some(c => c.id === selected) ? selected : 0;
  const activeTag = tags.includes(tag) ? tag : '';
  const items = menu.items.filter(item => (!category || item.category_id === category)
    && (!activeTag || item.tags.includes(activeTag)) && matchesMenu(item, query));

  return (
    <main className="space-y-3 p-4">
      <div className="flex gap-2">
        <label className="relative min-w-0 flex-1">
          <Search className="absolute top-3 left-3 text-slate-400" size={18} />
          <input type="search" aria-label="搜尋菜單" value={query} onChange={e => setQuery(e.target.value)}
            placeholder="搜尋餐點、口味或標籤" className="w-full rounded-xl border border-slate-200 bg-white py-2 pr-2 pl-9 text-base placeholder:text-sm focus:outline-orange-400" />
        </label>
        {!!tags.length && <select aria-label="篩選標籤" className="max-w-28 rounded-xl border border-slate-200 bg-white px-2 text-sm"
          value={activeTag} onChange={e => setTag(e.target.value)}>
          <option value="">全部標籤</option>
          {tags.map(value => <option value={value} key={value}>{value}</option>)}
        </select>}
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {[{ id: 0, name: '全部餐點' }, ...menu.categories].map(cat => (
          <button key={cat.id} aria-pressed={category === cat.id} onClick={() => setSelected(cat.id)}
            className={`shrink-0 rounded-full px-3.5 py-2 text-sm font-semibold transition ${
              category === cat.id ? 'bg-orange-600 text-white' : 'border border-slate-200 bg-white text-slate-600'
            }`}>{cat.name}</button>
        ))}
      </div>
      {!items.length && <p className="py-12 text-center text-sm text-slate-500">沒有符合條件的餐點</p>}
      {items.map(item => {
        const qty = quantities.get(item.id) ?? 0;
        const groups = itemGroups(item, menu.groups);
        const unavailable = unavailableGroup(groups);
        const sold = !!item.kitchen_sold_out || item.stock === 0 || !!unavailable;
        const full = item.stock !== null && qty >= item.stock;
        const locked = readOnly || sold || full;
        return (
          <article key={item.id} className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
            <button className="flex w-full items-start gap-3 p-4 pb-2 text-left" disabled={locked}
              onClick={() => open(item)} aria-label={'查看 ' + item.name}>
              {item.image_url && <img className="size-20 shrink-0 rounded-xl object-cover" loading="lazy" alt={item.name} src={item.image_url} />}
              <span className="min-w-0 flex-1 space-y-1 break-words">
                <span className="block font-bold text-slate-900">{item.name}</span>
                {item.description && <span className="block text-xs leading-relaxed text-slate-500">{item.description}</span>}
                <span className="flex flex-wrap gap-1 text-[11px] font-semibold">
                  {item.tags.map(t => <span key={t} className="rounded-md bg-orange-50 px-1.5 py-0.5 text-orange-800">{t}</span>)}
                  {!sold && item.stock !== null && <span className="rounded-md bg-rose-50 px-1.5 py-0.5 text-rose-700">限量剩 {item.stock} 份</span>}
                </span>
              </span>
            </button>
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3">
              <span className="font-bold text-orange-700">{unavailable ? `原價 NT$ ${item.price}` : menuPrice(item, groups)}</span>
              {qty > 0 && <span className="mr-auto text-xs font-bold text-slate-500">已選 {qty}</span>}
              {sold ? (
                <span className="text-xs font-semibold text-slate-500">{unavailable ? '必選規格已售完' : '已售完'}</span>
              ) : !readOnly && (
                <button disabled={full} aria-label={(groups.length ? '選擇規格 ' : '加入 ') + item.name}
                  className="flex min-h-10 min-w-10 items-center justify-center rounded-full bg-orange-600 text-sm font-bold text-white transition hover:bg-orange-700 disabled:bg-slate-400"
                  onClick={() => groups.length ? open(item) : add(item)}>
                  {full ? <span className="px-3">已達上限</span> : groups.length ? <span className="px-3">選規格</span> : <Plus size={19} />}
                </button>
              )}
            </div>
          </article>
        );
      })}
    </main>
  );
}
