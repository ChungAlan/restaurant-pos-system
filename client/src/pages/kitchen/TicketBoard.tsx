import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { BellRing, CheckCircle2, Clock, Flame } from 'lucide-react';
import dayjs from 'dayjs';
import { Choices } from '../../components/OrderLines';
import { stationLabels } from '../../lib/menu';
import type { OrderItemRecord, OrderRecord } from '../../types';

export type Advance = (order: OrderRecord, item?: OrderItemRecord) => void;

const lanes = [
  { status: 'PENDING', icon: BellRing, title: '待接單', color: 'text-amber-300', empty: '目前沒有待接的餐點' },
  { status: 'PREPARING', icon: Flame, title: '製作中', color: 'text-sky-300', empty: '目前沒有製作中的餐點' },
  { status: 'READY', icon: CheckCircle2, title: '已備妥', color: 'text-emerald-300', empty: '目前沒有備妥的餐點' },
] as const;

function duration(from: string, end: number) {
  const seconds = Math.max(0, Math.floor((end - Date.parse(from)) / 1000));
  return `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`;
}

function timing(item: OrderItemRecord, now: number) {
  if (item.status === 'PENDING') {
    return null;
  }
  if (item.status === 'PREPARING') {
    return item.started_at ? '製作中 · ' + duration(item.started_at, now) : '製作中 · 無開始時間';
  }
  const elapsed = item.started_at && item.ready_at ? '製作耗時 ' + duration(item.started_at, Date.parse(item.ready_at)) : '';
  const waiting = item.ready_at ? '備妥後 ' + duration(item.ready_at, now) : '';
  return [elapsed, waiting].filter(Boolean).join(' · ');
}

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
const Time = createContext(0);

function BoardClock({ children }: { children: ReactNode }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <Time value={now}>{children}</Time>;
}

function WaitTime({ created }: { created: string }) {
  const now = useContext(Time);
  const late = now - Date.parse(created) >= 10 * 60_000;
  return (
    <span data-late={late} className={`flex items-center gap-1 text-xs font-semibold tabular-nums ${late ? 'text-rose-300' : 'text-slate-300'}`}>
      <Clock size={14} />{late ? '逾時' : '已等'} {duration(created, now)}
    </span>
  );
}

function ItemTime({ item }: { item: OrderItemRecord }) {
  const now = useContext(Time);
  return <p className="text-xs tabular-nums text-slate-300">{timing(item, now)}</p>;
}

export default function TicketBoard({ orders, allowBatch, busy, failed, advance }: BoardProps) {
  return (
    <div className="grid flex-1 grid-cols-1 gap-4 lg:grid-cols-3">
      <BoardClock>
        {lanes.map(({ status, icon: Icon, title, color, empty }) => {
          const tickets = orders.map(order => ({ order, items: order.items.filter(item => item.status === status) }))
            .filter(ticket => ticket.items.length);
          const count = tickets.reduce((sum, ticket) => sum + ticket.items.reduce((qty, item) => qty + item.quantity, 0), 0);
          const pending = status === 'PENDING';
          const action = pending ? '開始製作' : '製作完成';
          const button = 'min-h-11 rounded-xl px-3 py-2 font-bold text-white transition disabled:opacity-50 ' +
            (pending ? 'bg-blue-600 hover:bg-blue-500' : 'bg-emerald-700 hover:bg-emerald-600');
          return (
            <section aria-label={title} key={status} className="min-w-0 space-y-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-3">
              <div className={`flex items-center justify-between gap-2 px-1 ${color}`}>
                <h2 className="flex items-center gap-2 text-lg font-bold"><Icon size={20} />{title}</h2>
                <span className="text-sm font-bold tabular-nums">{tickets.length} 單 · {count} 份</span>
              </div>
              {!count && <p className="py-8 text-center text-sm text-slate-400">{empty}</p>}
              {tickets.map(({ order, items }) => {
                const disabled = failed || busy.includes(order.id);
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
                    {items.map(item => (
                      <div key={item.id} className="space-y-2 border-t border-slate-700 pt-3">
                        <div className="flex items-start justify-between gap-3">
                          <DishDetails item={item} />
                          <span className="shrink-0 rounded-md bg-slate-700 px-2.5 py-0.5 text-lg font-bold text-amber-300">× {item.quantity}</span>
                        </div>
                        {!pending && <ItemTime item={item} />}
                        {status !== 'READY' && (
                          <button className={batch ? 'min-h-10 w-full rounded-xl border border-slate-600 text-sm font-bold hover:bg-slate-700 disabled:opacity-50' : 'w-full ' + button}
                            disabled={disabled} onClick={() => advance(order, item)}>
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
                      <button className={'w-full ' + button} disabled={disabled} onClick={() => advance(order)}>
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
