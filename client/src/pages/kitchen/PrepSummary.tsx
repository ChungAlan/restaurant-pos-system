import { useMemo } from 'react';
import type { OrderItemRecord, OrderRecord } from '../../types';
import { DishDetails, TicketNote } from './TicketBoard';

interface PrepGroup {
  item: OrderItemRecord;
  note: string | null;
  pending: number;
  preparing: number;
  tables: Map<string, number>;
}

/**
 * 將餐點、選項和備註組成彙總依據，避免合併不同做法。
 * 同品項有多種做法，下單順序與加價不影響備餐，名稱、規格、備註則不能混用。
 * @param item 訂單中的餐點快照
 * @param note 整單備註
 */
function prepKey(item: OrderItemRecord, note: string | null) {
  const data = item.options_json; // 下單時保存的新舊規格資料。
  // 用來辨認不同做法的規格內容。
  const choices = Array.isArray(data)
    ? data.map(/* 依群組和選項快照區分做法 */ c => [c.groupId, c.groupName, c.id, c.name]).sort()
    : Object.entries(data ?? {}).sort();
  return JSON.stringify([item.station, item.menu_item_id, item.item_name_snapshot, choices, item.item_note, note]);
}

/**
 * 依做法彙整待製作與製作中數量，保留各桌分配。
 * @param orders 目前工作站篩選後的訂單
 */
function groupOrders(orders: OrderRecord[]) {
  const groups = new Map<string, PrepGroup>(); // 以做法索引各組的份數及桌號。
  // 依整單備註區分特殊需求。
  for (const order of orders) {
    // 逐行計入尚需備餐的數量。
    for (const item of order.items) {
      if (item.status !== 'PENDING' && item.status !== 'PREPARING') {
        continue;
      }
      const key = prepKey(item, order.note); // 本行所屬的備餐組別。
      // 既有彙總或初次出現的品項統計。
      const group = groups.get(key) ?? { item, note: order.note, pending: 0, preparing: 0, tables: new Map<string, number>() };
      const table = order.table_code ?? '外帶'; // 分配份數時使用的桌號。
      group.tables.set(table, (group.tables.get(table) ?? 0) + item.quantity);
      group[item.status === 'PENDING' ? 'pending' : 'preparing'] += item.quantity;
      groups.set(key, group);
    }
  }
  return [...groups];
}

/** 把 orders 顯示為可一起備餐的品項與桌號分配。 */
export default function PrepSummary({ orders }: { orders: OrderRecord[] }) {
  // 訂單未變時沿用上次彙總結果。
  const groups = useMemo(/* 重算目前的備餐需求 */ () => groupOrders(orders), [orders]);
  return (
    <section aria-label="備餐彙總">
      <p className="mb-4 text-sm text-slate-400">依規格及備註分組，按最早點餐時間排列。已備妥的份數會自動扣除。</p>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {!groups.length && <p className="py-8 text-slate-400">目前沒有需要製作的餐點</p>}
        {groups.map(/* 列出各組的待製作和製作中份數 */ ([key, { item, note, pending, preparing, tables }]) => (
          <article key={key} className="space-y-3 rounded-2xl border border-slate-700 bg-slate-800 p-4">
            <div className="flex items-start justify-between gap-3">
              <DishDetails item={item} />
              <strong className="shrink-0 text-xl tabular-nums">{pending + preparing} 份</strong>
            </div>
            <TicketNote note={note} />
            <div className="flex flex-wrap gap-2 font-semibold">
              <span className="rounded-lg bg-amber-400/10 px-3 py-1 text-amber-300">待做 {pending} 份</span>
              <span className="rounded-lg bg-sky-400/10 px-3 py-1 text-sky-300">製作中 {preparing} 份</span>
            </div>
            <div className="flex flex-wrap gap-2 border-t border-slate-700 pt-3 text-sm">
              {[...tables].map(/* 標出各桌應分到幾份 */ ([table, qty]) => (
                <span key={table} className="rounded-md bg-slate-700 px-2 py-1">{table} × {qty}</span>
              ))}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
