import { useEffect, useState } from 'react';
import { BellRing } from 'lucide-react';
import dayjs from 'dayjs';
import { Choices } from '../../components/OrderLines';
import { services } from '../../lib/service';
import type { OrderItemRecord, OrderRecord, PosTable, ServiceRequest } from '../../types';

interface Props {
  tables: PosTable[];
  busy: boolean;
  select: (table: PosTable) => void;
  update: (url: string, data: object, post?: boolean) => void;
}

interface Task {
  table: PosTable;
  label: string;
  time: string | null;
  group: '呼叫' | '送餐' | '桌務';
  call?: ServiceRequest;
  dish?: OrderItemRecord;
  order?: OrderRecord;
}

/**
 * 將各桌呼叫、待送餐點和桌務整理為待辦清單。
 * @param tables 目前所有桌次的外場快照
 */
function collect(tables: PosTable[]) {
  const tasks: Task[] = []; // 各類外場工作共用的排序清單。
  // 逐桌收集待處理事項。
  for (const table of tables) {
    // 每筆服務請求對應一項呼叫。
    for (const call of table.requests) {
      tasks.push({ table, call, group: '呼叫', time: call.created_at,
        label: call.kind === 'CHECKOUT' ? '協助結帳' : services[call.kind] });
    }
    // 用訂單保留待送餐點的歸屬。
    for (const order of table.orders) {
      // 每行已備妥的品項獨立列入送餐工作。
      for (const dish of order.items) {
        if (dish.status === 'READY') {
          tasks.push({ table, order, dish, group: '送餐', time: dish.ready_at ?? order.created_at,
            label: dish.item_name_snapshot + ' × ' + dish.quantity });
        }
      }
    }
    if (table.status === 'OCCUPIED' && table.guest_count === null) {
      tasks.push({ table, group: '桌務', label: '待補人數', time: table.opened_at ?? table.updated_at });
    }
    if (table.status === 'NEEDS_CLEANING') {
      tasks.push({ table, group: '桌務', label: '待清桌', time: table.updated_at });
    }
  }
  return tasks.sort(/* 優先顯示呼叫和送餐，同類優先處理較早的工作 */ (a, b) => Number(a.group === '桌務') - Number(b.group === '桌務') ||
    (a.time ?? '').localeCompare(b.time ?? ''));
}

/** 依 table 桌況開桌或更新人數，busy 時停用，交由 update 送出。 */
export function VisitForm({ table, update, busy }: Pick<Props, 'update' | 'busy'> & { table: PosTable }) {
  const opening = table.status === 'AVAILABLE'; // 空桌需要先開桌，使用中的桌次可調整人數。
  return (
    <form className="flex flex-wrap items-end justify-between gap-3 rounded-2xl bg-slate-50 p-3"
      onSubmit={/* 送出人數及本次桌次憑證 */ event => {
        event.preventDefault();
        // 從表單取得的實際用餐人數。
        const guestCount = Number(new FormData(event.currentTarget).get('guests'));
        update(`/api/pos/tables/${table.id}/${opening ? 'open' : 'guests'}`,
          { sessionToken: table.session_token, guestCount, expectedGuestCount: table.guest_count }, opening);
      }}>
      <label className="text-sm font-bold">用餐人數
        <span className="mt-1 flex items-center gap-2">
          <input aria-label="用餐人數" type="number" min={1} max={table.capacity} name="guests" required
            className="w-20 rounded-lg border border-slate-300 bg-white p-2" defaultValue={table.guest_count ?? ''} />
          <span className="text-xs font-normal text-slate-500">最多 {table.capacity} 人
            {table.opened_at && <span className="block">{dayjs(table.opened_at).format('HH:mm')} 開桌</span>}
          </span>
        </span>
      </label>
      <button disabled={busy} className="rounded-xl bg-slate-900 px-4 py-3 text-sm font-bold text-white disabled:opacity-50">
        {opening ? '開桌' : table.guest_count ? '更新人數' : '補登人數'}
      </button>
    </form>
  );
}

/** 整理 tables 的待辦，select 切換桌次，update 推進進度，busy 期間暫停操作。 */
export default function FloorQueue({ tables, busy, select, update }: Props) {
  const [filter, setFilter] = useState('全部'); // 目前查看的待辦類別。
  // 計算等候時間的共用時間戳。
  const [now, setNow] = useState(/* 以進入工作台的時間為起點 */ () => Date.now());
  // 啟動等待時間更新。
  useEffect(() => {
    // 更新等待分鐘數的計時器。
    const timer = setInterval(/* 同步目前時間 */ () => setNow(Date.now()), 15000);
    // 卸載時清除計時器。
    return () => clearInterval(timer);
  }, []);
  const tasks = collect(tables); // 所有桌次尚未完成的工作。
  // 依類別篩選後要顯示的待辦。
  const rows = tasks.filter(/* 套用類別條件 */ task => filter === '全部' || task.group === filter);
  // 待辦操作按鈕的共用樣式。
  const action = 'min-h-10 rounded-xl bg-slate-900 px-3 text-xs font-bold text-white disabled:opacity-50';
  return (
    <section aria-label="外場待辦" className="rounded-3xl border border-slate-200 bg-white p-4 shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-bold"><BellRing size={18} className="text-orange-600" />外場待辦 · {tasks.length}</h2>
        <div className="flex gap-1">
          {['全部','呼叫','送餐','桌務'].map(/* 建立各類工作篩選按鈕 */ label => (
            <button key={label} aria-pressed={filter === label} className={`rounded-lg px-2 py-2 text-xs font-bold ${
              filter === label ? 'bg-orange-100 text-orange-800' : 'text-slate-600 hover:bg-slate-100'
            }`} onClick={/* 切換待辦分類 */ () => setFilter(label)}>{label}</button>
          ))}
        </div>
      </header>
      {!rows.length && <p className="pt-4 text-sm text-slate-500">目前沒有待辦事項</p>}
      <div className="mt-2 max-h-96 divide-y divide-slate-100 overflow-auto">
        {rows.map(/* 顯示目標桌次和可執行動作 */ ({ table, label, group, call, dish, order, time }) => {
          // 從發生時間到目前已經等候的完整分鐘數。
          const waiting = time ? Math.max(0, Math.floor((now - Date.parse(time)) / 60000)) : 0;
          return (
            <article key={[group, table.id, call?.id ?? dish?.id].join('-')} className="flex items-center gap-3 py-3">
              <button disabled={busy} aria-label="查看該桌帳單" title="查看該桌帳單"
                onClick={/* 前往相關桌次 */ () => select(table)} className="min-w-12 rounded-xl bg-slate-100 px-2 py-3 font-extrabold">{table.table_code}</button>
              <div className="min-w-0 flex-1 break-words text-sm">
                <div className={`mb-0.5 text-xs ${waiting >= 5 ? 'font-bold text-rose-700' : 'text-slate-500'}`}>
                  {group} · {waiting} 分鐘 {call?.accepted_by_name && '· ' + call.accepted_by_name + ' 處理中'}
                </div>
                <strong>{label}</strong>
                {dish && <Choices values={dish.options_json} />}
                {(call?.note || dish?.item_note) && <p className="text-amber-800">{call?.note || dish?.item_note}</p>}
                {order?.note && <p className="text-xs text-amber-800">整單備註・{order.note}</p>}
              </div>
              {call ? (
                <button className={action} disabled={busy} onClick={/* 接手或完成服務請求 */ () => update(
                  `/api/pos/tables/${table.id}/requests/${call.id}`,
                  { sessionToken: table.session_token, status: call.status === 'PENDING' ? 'ACCEPTED' : 'COMPLETED' }
                )}>{call.status === 'PENDING' ? '接手' : '完成服務'}</button>
              ) : dish && order ? (
                <button className={action} disabled={busy} aria-label={'送餐 ' + dish.item_name_snapshot}
                  onClick={/* 確認這一項已送到桌邊 */ () => update(`/api/orders/${order.id}/items/${dish.id}/status`, { status: 'SERVED', expectedStatus: 'READY' })}>送達</button>
              ) : <button className={action} disabled={busy} onClick={/* 開啟該桌處理桌務 */ () => select(table)}>前往桌位</button>}
            </article>
          );
        })}
      </div>
    </section>
  );
}
