import { useState } from 'react';
import type { PosTable } from '../../types';

interface Props {
  table: PosTable;
  tables: PosTable[];
  busy: boolean;
  update: (url: string, data: object, post?: boolean) => void;
}

export default function TransferForm({ table, tables, busy, update }: Props) {
  const [targetId, setTargetId] = useState(0);
  const options = tables.filter(t => t.id !== table.id && t.status !== 'NEEDS_CLEANING');
  const target = options.find(t => t.id === targetId);
  const merge = target?.status === 'OCCUPIED';
  const known = (table.guest_count ?? 0) + (target?.guest_count ?? 0);
  const missing = !table.guest_count || (merge && !target?.guest_count);
  const minimum = known + Number(!table.guest_count) + Number(merge && !target?.guest_count);
  const label = merge ? '併桌' : '移桌';
  return (
    <details className="rounded-xl border border-slate-200 p-3 text-sm">
      <summary className="cursor-pointer font-bold">移桌與併桌</summary>
      <form className="mt-3 space-y-3" onSubmit={e => {
        e.preventDefault();
        if (!target || !window.confirm(`將 ${table.table_code} ${label}至 ${target.table_code}？兩桌舊點餐碼都會失效，請顧客重新掃碼。`)) {
          return;
        }
        update(`/api/pos/tables/${table.id}/transfer`, {
          sessionToken: table.session_token, destinationId: target.id, destinationToken: target.session_token,
          mode: merge ? 'MERGE' : 'MOVE', guestCount: Number(new FormData(e.currentTarget).get('count')),
          sourceCount: table.guest_count, destinationCount: target.guest_count,
          orderIds: [...table.orders, ...target.orders].map(order => order.id),
        }, true);
      }}>
        <select aria-label="目標桌位" required value={target?.id ?? ''} onChange={e => setTargetId(Number(e.target.value))}
          className="w-full rounded-lg border border-slate-300 p-2">
          <option value="">選擇目標桌位</option>
          {options.map(t => <option key={t.id} value={t.id}>{t.table_code} · {t.status === 'AVAILABLE' ? '空桌' : '用餐中'}</option>)}
        </select>
        {target && <>
          <label>調整後共
            <input key={[target.id, minimum].join('-')} aria-label="調整後人數" type="number" name="count" required readOnly={!missing}
              min={minimum} max={target.capacity} defaultValue={minimum} className="mx-2 w-16 rounded-lg border border-slate-300 p-2" />
            人，上限 {target.capacity} 人
          </label>
          <p className="text-xs text-slate-600">合計 NT$ {Number((table.unpaid_total + target.unpaid_total).toFixed(2))} · 保留餐點與服務需求，兩桌都需重新掃碼。</p>
          <button disabled={busy || minimum > target.capacity} className="w-full rounded-xl bg-slate-900 p-3 font-bold text-white disabled:opacity-50">
            {minimum > target.capacity ? '超過座位容量' : '確認' + label}
          </button>
        </>}
      </form>
    </details>
  );
}
