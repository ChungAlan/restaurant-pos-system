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

const labels = { PENDING: '待製作', PREPARING: '製作中', READY: '已備妥', SERVED: '已上菜', CANCELLED: '已取消' };

export default function OrderLines({ items }: { items: OrderItemRecord[] }) {
  const partial = items.some(item => item.status !== items[0].status);
  const total = items.reduce((sum, item) => sum + item.quantity, 0);
  const ready = items.reduce((sum, item) => sum + (item.status === 'READY' ? item.quantity : 0), 0);
  const served = items.reduce((sum, item) => sum + (item.status === 'SERVED' ? item.quantity : 0), 0);
  return (
    <div className="space-y-2">
      {partial && (
        <p className="rounded-lg bg-emerald-50 px-2 py-1 text-xs font-bold text-emerald-800">
          {served ? '已送達' : '已備妥'} {served || ready} / {total} 份
        </p>
      )}
      <ul className="space-y-2 text-sm text-slate-800">
        {items.map(item => {
          const unit = Number(item.unit_price_snapshot);
          const amount = Math.round(unit * 100) * item.quantity / 100;
          return (
            <li key={item.id} className="flex items-start justify-between gap-2">
              <div className="min-w-0 break-words">
                <span className="font-semibold">{item.item_name_snapshot} × {item.quantity}</span>
                {partial && <span className="ml-2 inline-block text-xs font-semibold text-slate-600">{labels[item.status]}</span>}
                <Choices values={item.options_json} />
                {item.base_price_snapshot !== null && Number(item.base_price_snapshot) !== unit && (
                  <p className="text-xs text-slate-500">原價 NT$ {Number(item.base_price_snapshot)} · 每份 NT$ {unit}</p>
                )}
                {item.item_note && <p className="mt-1 text-xs text-amber-800">單品備註・{item.item_note}</p>}
              </div>
              <span className="shrink-0 font-semibold tabular-nums">NT$ {amount}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
