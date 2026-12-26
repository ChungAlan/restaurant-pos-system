import { useEffect, useRef, useState } from 'react';
import { Minus, Plus, X } from 'lucide-react';
import type { CartItem, MenuItem, ModifierGroup } from '../../types';
import { groupRule } from '../../lib/menu';
import { selection, unitCents } from './cart';

interface Props {
  item: MenuItem;
  groups: ModifierGroup[];
  line?: CartItem;
  remaining: number | null;
  close: () => void;
  save: (line: CartItem) => void;
}

export default function DishDialog({ item, groups, line, remaining, close, save }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const [quantity, setQuantity] = useState(line?.quantity ?? 1);
  const [note, setNote] = useState(line?.note ?? '');
  const [ids, setIds] = useState(line?.choices.map(c => c.id) ?? []);
  const { choices, valid } = selection(groups, ids);
  const unit = unitCents({ menuItem: item, choices }) / 100;
  const tooMany = remaining !== null && quantity > remaining;

  useEffect(() => {
    const element = modal.current!;
    element.showModal();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = overflow;
      element.close();
    };
  }, []);

  return (
    <dialog ref={modal} onCancel={close} aria-labelledby="dish-name"
      className="fixed inset-0 m-auto mb-0 max-h-[94dvh] w-full max-w-md overflow-hidden rounded-t-3xl bg-white text-slate-900 shadow-2xl backdrop:bg-slate-950/55 sm:mb-auto sm:rounded-3xl">
      <div className="flex max-h-[94dvh] flex-col">
        <header className="flex items-center justify-between gap-2 border-b border-slate-100 px-5 py-4">
          <h2 id="dish-name" className="break-all text-lg font-bold">{item.name}</h2>
          <button aria-label="關閉餐點詳細資料" className="rounded-full bg-slate-100 p-2" onClick={close}><X size={18} /></button>
        </header>
        <div className="space-y-5 overflow-y-auto overscroll-contain p-5">
          {item.image_url && <img className="aspect-[2/1] w-full rounded-2xl object-cover" src={item.image_url} alt={item.name} />}
          <div className="space-y-1 text-sm text-slate-600">
            <p className="break-words">{item.description}</p>
            <p>原價 NT$ {Number(item.price)}{remaining !== null && ` · 可選 ${remaining} 份`}</p>
          </div>
          {choices.length < ids.length && (
            <p className="text-sm font-medium text-rose-700">部分選項已停止供應，已從本次選擇移除，請核對後儲存。</p>
          )}
          {groups.map(group => {
            const picked = choices.filter(c => c.groupId === group.id);
            const single = group.max === 1;
            const enough = picked.length >= group.min && picked.length <= group.max;
            const clear = () => ids.filter(id => !group.choices.some(c => c.id === id));
            return (
              <fieldset key={group.id} className="min-w-0">
                <legend className="mb-2 w-full">
                  <span className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="break-all">{group.name}</strong>
                    <span className={`text-xs font-semibold ${enough ? 'text-slate-500' : 'text-orange-700'}`}>
                      {groupRule(group)}{!single && ` · 已選 ${picked.length}`}
                    </span>
                  </span>
                </legend>
                <div className="grid grid-cols-2 gap-2">
                  {group.choices.map(choice => {
                    const checked = picked.some(c => c.id === choice.id);
                    const disabled = !choice.available || (!checked && !single && picked.length >= group.max);
                    return (
                      <label key={choice.id} className={`flex min-h-12 items-center gap-2 rounded-xl border px-3 py-2 text-sm transition ${
                        checked ? 'border-orange-500 bg-orange-50 text-orange-950' : 'border-slate-200'
                      } ${disabled ? 'opacity-50' : 'cursor-pointer'}`}>
                        <input type={single ? 'radio' : 'checkbox'} name={'group-' + group.id} aria-label={choice.name}
                          className="size-4 shrink-0 accent-orange-600" checked={checked} disabled={disabled} onChange={() => {
                            if (single) {
                              setIds([...clear(), choice.id]);
                            } else {
                              setIds(checked ? ids.filter(id => id !== choice.id) : [...ids, choice.id]);
                            }
                          }} />
                        <span className="break-all font-semibold">{choice.name}
                          {!choice.available ? <small className="block">已停售</small> : choice.price > 0 && (
                            <small className="block font-medium text-orange-700">+ NT$ {choice.price}</small>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {single && !group.min && picked.length > 0 && (
                  <button className="mt-2 py-1 text-xs font-bold text-orange-700" onClick={() => setIds(clear())}>清除選擇</button>
                )}
              </fieldset>
            );
          })}
          <label className="block text-sm font-bold">單品備註
            <textarea aria-label="單品備註" maxLength={255} className="mt-2 block w-full rounded-xl border border-slate-200 p-3 text-base font-normal"
              placeholder="例如果醬另外放" rows={2} value={note} onChange={e => setNote(e.target.value)} />
          </label>
        </div>
        <footer className="space-y-3 border-t border-slate-100 bg-white px-5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-bold">每份 NT$ {unit}</span>
            <div className="flex items-center gap-3 font-bold">
              <button aria-label="減少份數" className="rounded-full bg-slate-100 p-2.5 disabled:opacity-40"
                disabled={quantity <= 1} onClick={() => setQuantity(quantity - 1)}><Minus size={17} /></button>
              <span>{quantity}</span>
              <button aria-label="增加份數" className="rounded-full bg-slate-100 p-2.5 disabled:opacity-40"
                disabled={remaining !== null && quantity >= remaining} onClick={() => setQuantity(quantity + 1)}><Plus size={17} /></button>
            </div>
          </div>
          {(tooMany || !valid) && <p className="text-sm text-orange-800">
            {item.kitchen_sold_out ? '餐點已售完，請選擇其他餐點' : tooMany ? '庫存不足，請減少份數' : '請依各群組的規則選擇餐點規格'}
          </p>}
          <button disabled={!valid || tooMany} onClick={() => save({ menuItem: item, choices, quantity, note: note.trim() })}
            className="flex w-full items-center justify-between rounded-2xl bg-orange-600 px-5 py-3.5 font-bold text-white disabled:bg-slate-400">
            <span>{line ? '儲存變更' : '加入購物車'}</span>
            <span>NT$ {unitCents({ menuItem: item, choices }) * quantity / 100}</span>
          </button>
        </footer>
      </div>
    </dialog>
  );
}
