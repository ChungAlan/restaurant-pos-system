import type { OrderItemRecord, SelectedChoice } from '../types';

export function Choices({ values, kitchen = false }: {
  values: SelectedChoice[] | Record<string, string> | null;
  kitchen?: boolean;
}) {
  if (!values) {
    return null;
  }
  const labels = Array.isArray(values)
    ? values.map(c => c.groupName + '・' + c.name + (!kitchen && c.price ? ` +NT$ ${c.price}` : ''))
    : Object.entries(values).map(([name, value]) => name + '・' + String(value));
  return labels.length ? (
    <div className={kitchen ? 'mt-1 text-sm text-sky-200' : 'mt-1 text-xs leading-relaxed text-slate-600'}>
      {labels.map((text, i) => <div key={i}>{text}</div>)}
    </div>
  ) : null;
}

export default function OrderLines({ items, kitchen = false }: { items: OrderItemRecord[]; kitchen?: boolean }) {
  return (
    <ul className={kitchen ? 'space-y-3 text-slate-100' : 'space-y-2 text-sm text-slate-800'}>
      {items.map((item, idx) => {
        const unit = Number(item.unit_price_snapshot);
        const total = Math.round(unit * 100) * item.quantity / 100;
        return (
          <li key={item.id ?? idx} className="flex items-start justify-between gap-2">
            <div className="min-w-0 break-words">
              <span className="font-semibold">{item.item_name_snapshot}{!kitchen && ` × ${item.quantity}`}</span>
              <Choices values={item.options_json} kitchen={kitchen} />
              {!kitchen && item.base_price_snapshot !== null && Number(item.base_price_snapshot) !== unit && (
                <p className="text-xs text-slate-500">原價 NT$ {Number(item.base_price_snapshot)} · 每份 NT$ {unit}</p>
              )}
              {item.item_note && <p className={kitchen ? 'mt-1 font-bold text-amber-300' : 'mt-1 text-xs text-amber-800'}>
                單品備註・{item.item_note}
              </p>}
            </div>
            {kitchen ? (
              <span className="shrink-0 rounded-md bg-slate-700 px-2.5 py-0.5 font-bold text-amber-300">× {item.quantity}</span>
            ) : (
              <span className="shrink-0 font-semibold tabular-nums">NT$ {total}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
