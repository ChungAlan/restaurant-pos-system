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

/** 顯示當班現金、交班紀錄和個人收據，透過 back 返回桌況。 */
export default function FinancePanel({ back }: { back: () => void }) {
  const { api, socket, user } = useStaff(); // 收銀員專用的請求工具、通知連線與身分。
  const [data, setData] = useState<Finance>(); // 個人班次和最近收據的查詢結果。
  const [countedAt, setCountedAt] = useState<Finance['shift']>(null); // 輸入實點金額當下的班次和帳面現金。
  const [busy, setBusy] = useState(false); // 等待財務操作完成時鎖定送出按鈕。
  const [loadFailed, setLoadFailed] = useState(false); // 同步失敗時停用舊帳務，等成功重讀才恢復操作。
  const [error, setError] = useState(''); // 獨立保留寫入失敗原因，避免後續查詢成功時誤清除。
  const begin = useLatestRequest(); // 開始新查詢時取消上一次讀取。
  /** 同步本人班次和收據，忽略較早送出的過期查詢。 */
  const load = useCallback(() => {
    const signal = begin(); // 辨識過期查詢的中止訊號。
    return api.get<Finance>('/api/pos/finance', { signal, timeout: 10000 }).then(/* 採用仍有效的財務快照 */ res => {
      if (!signal.aborted) {
        setData(res.data);
        setLoadFailed(false);
      }
    }).catch(/* 查詢被取代時不顯示錯誤 */ () => {
      if (!signal.aborted) {
        setLoadFailed(true);
      }
    });
  }, [api, begin]);
  // 同帳號其他工作台完成收款、退款或交班時重讀資料。
  useEffect(() => {
    void load();
    socket.on('finance_updated', load);
    socket.on('connect', load);
    // 離開帳務頁時移除事件監聽。
    return () => {
      socket.off('finance_updated', load);
      socket.off('connect', load);
    };
  }, [load, socket]);
  /**
   * 送出開班、交班或退款資料並重新核對結果。
   * @param path 財務操作的相對路徑
   * @param body 本次操作的金額或退款原因
   */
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
  const shift = data?.shift; // 目前仍在進行的班次。
  // 同一班次的現金異動時清空輸入，其他裝置只更新非現金收據時保留盤點進度。
  const formKey = shift ? `${shift.id}:${shift.expected}` : 'new';
  const needsRecount = !!shift && countedAt?.id === shift.id && countedAt.expected !== shift.expected; // 提醒已開始盤點的收銀員重算。
  // 財務操作按鈕的共用樣式。
  const button = 'rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50';
  return (
    <main className="mx-auto max-w-3xl space-y-5 p-5 text-slate-900">
      <header className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <h1 className="text-xl font-bold">交班與收據 · {user.displayName}</h1>
        <button className={button} onClick={back}>返回收銀</button>
      </header>
      {error && <p role="alert" className="text-rose-700">{error}</p>}
      {loadFailed && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-amber-50 p-4 text-amber-900">
          <p>無法同步最新帳務，請重新讀取後再交班或退款。</p>
          <button type="button" className={button} onClick={load}>重新讀取帳務</button>
        </div>
      )}
      {!loadFailed && data && <>
        <section className="space-y-3 rounded-2xl bg-slate-100 p-5 print:hidden">
          <h2 className="font-bold">{shift ? '應有現金 NT$ ' + shift.expected : '尚未開班'}</h2>
          <p className="text-sm">開班後只計入本帳號當班的淨收現金及備用金。交班後鎖定此班收據。</p>
          {needsRecount && <p role="alert" className="font-semibold text-amber-800">應有現金已變更，請重新盤點。</p>}
          <form key={formKey} className="flex flex-wrap gap-3" onSubmit={/* 依班次狀態提交備用金或實點金額 */ event => {
            event.preventDefault();
            if (busy || needsRecount) {
              return;
            }
            // 開班時的備用金或交班時的實點現金。
            const amount = Number(new FormData(event.currentTarget).get('amount'));
            void (shift ? save('shifts/' + shift.id + '/close', { counted: amount, expected: shift.expected })
              : save('shifts', { opening: amount }));
          }}>
            <label>{shift ? '實際盤點' : '開班備用金'}
              <input className="ml-2 w-32 rounded-lg bg-white p-2" type="number" name="amount" required min="0" step="0.01"
                onChange={/* 僅在實際輸入時記住盤點依據 */ event => setCountedAt(event.target.value && shift ? shift : null)} />
            </label>
            <button className={button} disabled={busy || needsRecount}>{shift ? '確認交班' : '確認開班'}</button>
          </form>
          {data.closed.map(/* 對照各次交班的應有與實點金額 */ row => <p className="flex flex-wrap justify-between gap-2 text-sm" key={row.id}>
            {dayjs(row.closed_at).format('MM/DD HH:mm')} · 應有 {row.expected} · 實點 {row.counted}
            <b>交班差額 NT$ {Math.round((Number(row.counted) - Number(row.expected)) * 100) / 100}</b>
          </p>)}
        </section>
        <h2 className="font-bold print:hidden">我的收據 · 最近 30 筆</h2>
        {data.receipts.map(/* 逐張列出收據明細與退款紀錄 */ row => (
          <details key={row.id} className="rounded-2xl border border-slate-200 p-4 print:hidden print:open:block">
            <summary className="cursor-pointer font-bold">#{row.id} · {row.tableCode} 桌 · NT$ {row.totalDue} {row.refunded_at && '· 已退款'}</summary>
            <div className="mt-3 space-y-3 text-sm">
              <p>{dayjs(row.paidAt).format('YYYY/MM/DD HH:mm:ss')} · {row.cashier.displayName}</p>
              <OrderLines items={row.items} />
              <p>折抵 {row.discount} · {paymentText(row)} · 找零 {row.changeGiven}</p>
              {row.refunded_at && <p className="break-all text-rose-700">退款原因 · {row.refund_reason}</p>}
              <button className={button + ' print:hidden'} onClick={/* 只列印按鈕所在的收據 */ e => {
                const active = e.currentTarget.closest('details'); // 本次要列印的收據區塊。
                // 只展開目標收據，避免把其他收據一起印出。
                for (const el of document.querySelectorAll('details')) {
                  el.open = el === active;
                }
                window.print();
              }}>列印收據</button>
              {!row.refunded_at && row.shift_id === (shift?.id ?? null) && (
                <form className="flex flex-wrap gap-2 print:hidden" onSubmit={/* 確認整筆沖回後送出原因 */ e => {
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
