import { Minus, Plus, Trash2 } from 'lucide-react';
import { Choices } from '../../components/OrderLines';
import type { CartItem, MenuItem } from '../../types';
import { lineKey, unitCents } from './cart';

interface Props {
  cart: CartItem[];
  locked: boolean;
  currentItems: Map<number, MenuItem>;
  quantities: Map<number, number>;
  changed: Set<CartItem>;
  edit: (line: CartItem) => void;
  change: (line: CartItem, quantity: number) => void;
}

export default function CartLines({ cart, locked, currentItems, quantities, changed, edit, change }: Props) {
  return (
    <div className="divide-y divide-slate-100">
      {cart.map(line => {
        const { menuItem, choices, note, quantity } = line;
        const item = currentItems.get(menuItem.id);
        const limit = !item || !!item.kitchen_sold_out || (item.stock !== null && (quantities.get(item.id) ?? 0) >= item.stock);
        return (
          <article key={lineKey(line)} className="space-y-2 py-3">
            <div className="flex items-start justify-between gap-2 font-bold">
              <span className="min-w-0 break-words">{menuItem.name}</span>
              <span className="shrink-0">NT$ {unitCents(line) * quantity / 100}</span>
            </div>
            <Choices values={choices} />
            {note && <p className="break-words text-xs text-amber-800">單品備註・{note}</p>}
            {!locked && changed.has(line) && (
              <p role="alert" className="rounded-lg bg-amber-50 p-2 text-xs font-medium text-amber-900">
                規格或售價已更新，請編輯這份餐點並確認。
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="text-xs text-slate-500">每份 NT$ {unitCents(line) / 100}</span>
              {item && !locked && <button className="mr-auto p-1 font-bold text-orange-700"
                aria-label={'編輯 ' + menuItem.name} onClick={() => edit(line)}>編輯</button>}
              <div className="flex items-center gap-2">
                <button aria-label={'移除 ' + menuItem.name} className="p-1.5 text-slate-400" disabled={locked}
                  onClick={() => change(line, 0)}><Trash2 size={16} /></button>
                <button aria-label={'減少 ' + menuItem.name} className="rounded-full border border-slate-200 p-2 text-slate-600"
                  disabled={locked} onClick={() => change(line, quantity - 1)}><Minus size={16} /></button>
                <span className="min-w-4 text-center font-bold">{quantity}</span>
                <button aria-label={'增加 ' + menuItem.name} className="rounded-full bg-orange-600 p-2 text-white disabled:bg-slate-300"
                  disabled={locked || limit || changed.has(line)} onClick={() => change(line, quantity + 1)}><Plus size={16} /></button>
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
