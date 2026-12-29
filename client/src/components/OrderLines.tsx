import type { OrderItemRecord, SelectedChoice } from '../types';

/** 將 values 中的新舊規格整理成文字，kitchen 為真時隱藏加價。 */
export function Choices({ values, kitchen = false }: {
  values: SelectedChoice[] | Record<string, string> | null;
  kitchen?: boolean;
}) {
  if (!values) {
    return null;
  }
  // 依訂單保存的群組和選項產生顯示文字。
  const labels = Array.isArray(values)
    ? values.map(/* 組合選項名稱與加價 */ c => c.groupName + '・' + c.name + (!kitchen && c.price ? ` +NT$ ${c.price}` : ''))
    : Object.entries(values).map(/* 相容舊版鍵值規格 */ ([name, value]) => name + '・' + String(value));
  return labels.length ? (
    <div className={kitchen ? 'mt-1 text-sm text-sky-200' : 'mt-1 text-xs leading-relaxed text-slate-600'}>
      {labels.map(/* 用索引區分重複標籤 */ (text, i) => <div key={i}>{text}</div>)}
    </div>
  ) : null;
}

// 餐點明細各製作狀態對應的中文標籤。
const labels = { PENDING: '待製作', PREPARING: '製作中', READY: '已備妥', SERVED: '已上菜', CANCELLED: '已取消' };

/** 依 items 的下單快照列出明細、備註、份數和金額。 */
export default function OrderLines({ items }: { items: OrderItemRecord[] }) {
  // 各行進度不一致時才顯示部分送餐統計。
  const partial = items.some(/* 與首項比對進度 */ item => item.status !== items[0].status);
  // 訂單總份數，同一行可含多份。
  const total = items.reduce(/* 累加每行份數 */ (sum, item) => sum + item.quantity, 0);
  // 已備妥但還沒送達的份數。
  const ready = items.reduce(/* 只加總備妥數量 */ (sum, item) => sum + (item.status === 'READY' ? item.quantity : 0), 0);
  // 外場已確認送達的份數。
  const served = items.reduce(/* 只加總送達數量 */ (sum, item) => sum + (item.status === 'SERVED' ? item.quantity : 0), 0);
  return (
    <div className="space-y-2">
      {partial && (
        <p className="rounded-lg bg-emerald-50 px-2 py-1 text-xs font-bold text-emerald-800">
          {served ? '已送達' : '已備妥'} {served || ready} / {total} 份
        </p>
      )}
      <ul className="space-y-2 text-sm text-slate-800">
        {items.map(/* 逐行顯示下單時的品項 */ item => {
          const unit = Number(item.unit_price_snapshot); // 當時含加價的單價，轉成數值供計算。
          const amount = Math.round(unit * 100) * item.quantity / 100; // 此行全部份數的小計。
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
