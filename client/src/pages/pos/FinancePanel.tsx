import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import dayjs from 'dayjs';
import OrderLines from '../../components/OrderLines';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';
import type { CheckoutReceipt } from '../../types';
import { paymentText } from '../../lib/payments';

interface Finance {
  shift: { id: number; expected: number; opening: string } | null;
  closed: { id: number; closed_at: string; expected: string; counted: string }[];
  receipts: (CheckoutReceipt & { shift_id: number | null; refunded_at: string | null; refund_reason: string | null })[];
}

export default function FinancePanel({ back }: { back: () => void }) {
  const { api, socket, user } = useStaff();
  const [data, setData] = useState<Finance>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const begin = useLatestRequest();
  const load = useCallback(() => {
    const signal = begin();
    return api.get<Finance>('/api/pos/finance', { signal, timeout: 10000 }).then(res => {
      if (!signal.aborted) {
        setData(res.data);
      }
    }).catch(() => {
      if (!signal.aborted) {
        setError('無法取得收據，請重新整理');
      }
    });
  }, [api, begin]);
  useEffect(() => {
    void load();
    socket.on('table_updated', load);
    socket.on('connect', load);
    return () => {
      socket.off('table_updated', load);
      socket.off('connect', load);
    };
  }, [load, socket]);
  async function save(path: string, body: object) {
    setBusy(true);
    setError('');
    try {
      await api.post('/api/pos/' + path, body);
    } catch (err) {
      setError(axios.isAxiosError(err) && err.response?.data?.message || '未收到確認，請核對最新資料');
    } finally {
      await load();
      setBusy(false);
    }
  }
  const shift = data?.shift;
  const button = 'rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50';
  return (
    <main className="mx-auto max-w-3xl space-y-5 p-5 text-slate-900">
      <header className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <h1 className="text-xl font-bold">交班與收據 · {user.displayName}</h1>
        <button className={button} onClick={back}>返回收銀</button>
      </header>
      {error && <p role="alert" className="text-rose-700">{error}</p>}
      {data && <>
        <section className="space-y-3 rounded-2xl bg-slate-100 p-5 print:hidden">
          <h2 className="font-bold">{shift ? '應有現金 NT$ ' + shift.expected : '尚未開班'}</h2>
          <p className="text-sm">開班後只計入本帳號當班的淨收現金及備用金。交班後鎖定此班收據。</p>
          <form key={shift?.id ?? 'new'} className="flex flex-wrap gap-3" onSubmit={event => {
            event.preventDefault();
            const amount = Number(new FormData(event.currentTarget).get('amount'));
            void (shift ? save('shifts/' + shift.id + '/close', { counted: amount, expected: shift.expected })
              : save('shifts', { opening: amount }));
          }}>
            <label>{shift ? '實際盤點' : '開班備用金'}
              <input className="ml-2 w-32 rounded-lg bg-white p-2" type="number" name="amount" required min="0" step="0.01" />
            </label>
            <button className={button} disabled={busy}>{shift ? '確認交班' : '確認開班'}</button>
          </form>
          {data.closed.map(row => <p className="flex flex-wrap justify-between gap-2 text-sm" key={row.id}>
            {dayjs(row.closed_at).format('MM/DD HH:mm')} · 應有 {row.expected} · 實點 {row.counted}
            <b>交班差額 NT$ {Math.round((Number(row.counted) - Number(row.expected)) * 100) / 100}</b>
          </p>)}
        </section>
        <h2 className="font-bold print:hidden">我的收據 · 最近 30 筆</h2>
        {data.receipts.map(row => (
          <details key={row.id} className="rounded-2xl border border-slate-200 p-4 print:hidden print:open:block">
            <summary className="cursor-pointer font-bold">#{row.id} · {row.tableCode} 桌 · NT$ {row.totalDue} {row.refunded_at && '· 已退款'}</summary>
            <div className="mt-3 space-y-3 text-sm">
              <p>{dayjs(row.paidAt).format('YYYY/MM/DD HH:mm:ss')} · {row.cashier.displayName}</p>
              <OrderLines items={row.items} />
              <p>折抵 {row.discount} · {paymentText(row)} · 找零 {row.changeGiven}</p>
              {row.refunded_at && <p className="break-all text-rose-700">退款原因 · {row.refund_reason}</p>}
              <button className={button + ' print:hidden'} onClick={e => {
                const active = e.currentTarget.closest('details');
                for (const el of document.querySelectorAll('details')) {
                  el.open = el === active;
                }
                window.print();
              }}>列印收據</button>
              {!row.refunded_at && row.shift_id === (shift?.id ?? null) && (
                <form className="flex flex-wrap gap-2 print:hidden" onSubmit={e => {
                  e.preventDefault();
                  if (window.confirm(`將收據 #${row.id} 整筆沖回 NT$ ${row.totalDue}？此操作僅登記帳務。`)) {
                    void save('receipts/' + row.id + '/refund', { reason: new FormData(e.currentTarget).get('reason') });
                  }
                }}>
                  <input className="min-w-0 flex-1 rounded-xl border border-slate-200 p-2" name="reason" placeholder="退款原因"
                    aria-label="退款原因" required maxLength={100} />
                  <button className="rounded-xl bg-rose-700 p-3 font-bold text-white" disabled={busy}>整筆退款</button>
                </form>
              )}
            </div>
          </details>
        ))}
      </>}
    </main>
  );
}
