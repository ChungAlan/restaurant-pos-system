import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { BellRing, CheckCircle2, Clock, Flame } from 'lucide-react';
import dayjs from 'dayjs';
import { Choices } from '../../components/OrderLines';
import { stationLabels } from '../../lib/menu';
import type { OrderItemRecord, OrderRecord } from '../../types';

export type Advance = (order: OrderRecord, item?: OrderItemRecord) => void;

// 三種製作進度對應的欄位標題、顏色和空白提示。
const lanes = [
  { status: 'PENDING', icon: BellRing, title: '待接單', color: 'text-amber-300', empty: '目前沒有待接的餐點' },
  { status: 'PREPARING', icon: Flame, title: '製作中', color: 'text-sky-300', empty: '目前沒有製作中的餐點' },
  { status: 'READY', icon: CheckCircle2, title: '已備妥', color: 'text-emerald-300', empty: '目前沒有備妥的餐點' },
] as const;

/**
 * 將兩個時間點的差距轉成分秒，避免出現負數。
 * @param from 後端提供的開始時間字串
 * @param end 結束時間的毫秒時間戳
 */
function duration(from: string, end: number) {
  // 忽略未滿一秒的差值與裝置時鐘偏差造成的負值。
  const seconds = Math.max(0, Math.floor((end - Date.parse(from)) / 1000));
  return `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`;
}

/**
 * 區分持續製作時間、已完成的耗時與備妥後等待時間。
 * @param item 含開始和備妥時間的餐點明細
 * @param now 看板目前時間，單位為毫秒
 */
function timing(item: OrderItemRecord, now: number) {
  if (item.status === 'PENDING') {
    return null;
  }
  if (item.status === 'PREPARING') {
    return item.started_at ? '製作中 · ' + duration(item.started_at, now) : '製作中 · 無開始時間';
  }
  // 完成製作後固定使用開始到備妥的時間差。
  const elapsed = item.started_at && item.ready_at ? '製作耗時 ' + duration(item.started_at, Date.parse(item.ready_at)) : '';
  // 從備妥至當下持續增加的等候時間。
  const waiting = item.ready_at ? '備妥後 ' + duration(item.ready_at, now) : '';
  return [elapsed, waiting].filter(Boolean).join(' · ');
}

/** 顯示 item 的工作站、餐點快照、客製選項和單品備註。 */
export function DishDetails({ item }: { item: OrderItemRecord }) {
  return (
    <div className="min-w-0 break-words">
      <p className="text-xs font-semibold text-slate-400">{stationLabels[item.station]}</p>
      <h4 className="text-lg font-bold">{item.item_name_snapshot}</h4>
      <Choices values={item.options_json} kitchen />
      {item.item_note && <p className="mt-1 text-sm font-bold text-amber-300">單品備註・{item.item_note}</p>}
    </div>
  );
}

/** 顯示整單共用的 note 備註。 */
export function TicketNote({ note }: { note: string | null }) {
  return note && <p className="break-words rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
    整單備註・{note}
  </p>;
}

interface BoardProps {
  orders: OrderRecord[];
  allowBatch: boolean;
  busy: number[];
  failed: boolean;
  advance: Advance;
}

// 共用一個時鐘，只刷新計時文字，避免每秒重新分欄並渲染整份訂單。
const Time = createContext(0); // 看板內共用的毫秒時間戳。

/** 讓 children 內的所有計時元件共用一個時鐘。 */
function BoardClock({ children }: { children: ReactNode }) {
  // 最近一次時鐘更新時間。
  const [now, setNow] = useState(/* 初始化共用時鐘 */ () => Date.now());
  // 掛載時啟動看板時鐘。
  useEffect(() => {
    // 整個看板只建立一個定時器。
    const timer = setInterval(/* 讀取真實時間以避免計時漂移 */ () => setNow(Date.now()), 1000);
    // 卸載時停止更新。
    return () => clearInterval(timer);
  }, []);
  return <Time value={now}>{children}</Time>;
}

/** 從 created 計算整單等待時間並提示久候。 */
function WaitTime({ created }: { created: string }) {
  const now = useContext(Time); // 全看板共用的現在時間。
  const late = now - Date.parse(created) >= 10 * 60_000; // 下單滿十分鐘時標示久候。
  return (
    <span data-late={late} className={`flex items-center gap-1 text-xs font-semibold tabular-nums ${late ? 'text-rose-300' : 'text-slate-300'}`}>
      <Clock size={14} />{late ? '逾時' : '已等'} {duration(created, now)}
    </span>
  );
}

/** 根據 item 製作階段更新計時文字。 */
function ItemTime({ item }: { item: OrderItemRecord }) {
  const now = useContext(Time); // 計算這行製作或等待時長的基準。
  return <p className="text-xs tabular-nums text-slate-300">{timing(item, now)}</p>;
}

/** 將 orders 分欄顯示，allowBatch 控制整單操作，busy 與 failed 限制送出，advance 推進狀態。 */
export default function TicketBoard({ orders, allowBatch, busy, failed, advance }: BoardProps) {
  return (
    <div className="grid flex-1 grid-cols-1 gap-4 lg:grid-cols-3">
      <BoardClock>
        {lanes.map(/* 逐欄整理製作進度 */ ({ status, icon: Icon, title, color, empty }) => {
          // 只保留本欄狀態下仍有明細的訂單。
          const tickets = orders.map(/* 保留原訂單並挑出屬於本欄的明細 */ order => ({ order, items: order.items.filter(/* 核對餐點進度 */ item => item.status === status) }))
            .filter(/* 略過本欄沒有品項的單據 */ ticket => ticket.items.length);
          // 本欄所有品項的總份數。
          const count = tickets.reduce(/* 加總各張單據的份數 */ (sum, ticket) => sum + ticket.items.reduce(/* 計算每行實際餐點數量 */ (qty, item) => qty + item.quantity, 0), 0);
          const pending = status === 'PENDING'; // 本欄是否處於待接單階段。
          const action = pending ? '開始製作' : '製作完成'; // 依欄位提供的下一步動作。
          // 單項和整單操作按鈕的共用樣式。
          const button = 'min-h-11 rounded-xl px-3 py-2 font-bold text-white transition disabled:opacity-50 ' +
            (pending ? 'bg-blue-600 hover:bg-blue-500' : 'bg-emerald-700 hover:bg-emerald-600');
          return (
            <section aria-label={title} key={status} className="min-w-0 space-y-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-3">
              <div className={`flex items-center justify-between gap-2 px-1 ${color}`}>
                <h2 className="flex items-center gap-2 text-lg font-bold"><Icon size={20} />{title}</h2>
                <span className="text-sm font-bold tabular-nums">{tickets.length} 單 · {count} 份</span>
              </div>
              {!count && <p className="py-8 text-center text-sm text-slate-400">{empty}</p>}
              {tickets.map(/* 依訂單決定可用操作 */ ({ order, items }) => {
                // 同步失敗或這張訂單處理中時禁止操作。
                const disabled = failed || busy.includes(order.id);
                // 僅在檢視完整且狀態符合時提供整單按鈕。
                const batch = allowBatch && items.length > 1 && items.length === order.items.length;
                return (
                  <article key={order.id} className="space-y-3 rounded-2xl border-2 border-slate-700 bg-slate-800 p-4 shadow-lg has-[[data-late=true]]:border-rose-400">
                    <header className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-3">
                        <h3 className="rounded-lg bg-orange-400 px-3 py-1 text-xl font-extrabold text-slate-950">{order.table_code}</h3>
                        <div className="min-w-0 text-xs tabular-nums text-slate-300">
                          <p title={order.order_no} className="font-mono uppercase">#{order.order_no.slice(-6)}</p>
                          <time dateTime={order.created_at}>{dayjs(order.created_at).format('HH:mm:ss')}</time>
                        </div>
                      </div>
                      {status !== 'READY' && <WaitTime created={order.created_at} />}
                    </header>
                    {order.guest_label && <p className="break-all text-sm text-sky-200">點餐人 · {order.guest_label}</p>}
                    <TicketNote note={order.note} />
                    {items.map(/* 列出個別餐點與計時 */ item => (
                      <div key={item.id} className="space-y-2 border-t border-slate-700 pt-3">
                        <div className="flex items-start justify-between gap-3">
                          <DishDetails item={item} />
                          <span className="shrink-0 rounded-md bg-slate-700 px-2.5 py-0.5 text-lg font-bold text-amber-300">× {item.quantity}</span>
                        </div>
                        {!pending && <ItemTime item={item} />}
                        {status !== 'READY' && (
                          <button className={batch ? 'min-h-10 w-full rounded-xl border border-slate-600 text-sm font-bold hover:bg-slate-700 disabled:opacity-50' : 'w-full ' + button}
                            disabled={disabled} onClick={/* 只推進此項 */ () => advance(order, item)}>
                            {batch ? '此項' : ''}{action}
                          </button>
                        )}
                      </div>
                    ))}
                    {status === 'READY' ? (
                      <p className="rounded-lg bg-emerald-400/10 p-2 text-center text-sm font-bold text-emerald-300">
                        等待外場確認送餐
                      </p>
                    ) : batch && (
                      <button className={'w-full ' + button} disabled={disabled} onClick={/* 推進整張訂單 */ () => advance(order)}>
                        整單{action}
                      </button>
                    )}
                  </article>
                );
              })}
            </section>
          );
        })}
      </BoardClock>
    </div>
  );
}
