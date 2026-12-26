import { useRef, useState } from 'react';
import { BellRing, X } from 'lucide-react';
import axios from 'axios';
import dayjs from 'dayjs';
import type { ServiceRequest } from '../../types';
import { activeRequest, services, serviceStatus } from '../../lib/service';

interface Props {
  tableCode: string;
  token: string;
  requests: ServiceRequest[];
  refresh: () => Promise<void>;
  newId: () => string;
}

export default function ServiceBell({ tableCode, token, requests, refresh, newId }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const retry = useRef<{ key: string; id: string } | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = requests.filter(activeRequest);
  async function send(kind: ServiceRequest['kind'], cancelId?: number) {
    setBusy(true);
    setError('');
    const path = '/api/tables/' + encodeURIComponent(tableCode) + '/requests';
    try {
      if (cancelId) {
        await axios.post(path + '/' + cancelId + '/cancel', { sessionToken: token }, { timeout: 10000 });
      } else {
        const key = JSON.stringify([kind, note]);
        if (retry.current?.key !== key) {
          retry.current = { key, id: newId() };
        }
        await axios.post(path, { sessionToken: token, kind, note, requestId: retry.current.id }, { timeout: 10000 });
        setNote('');
        retry.current = null;
      }
    } catch (err) {
      setError(axios.isAxiosError(err) && err.response?.data?.message || '尚未收到回覆，請先確認服務紀錄');
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  return (
    <>
      <button aria-label="呼叫服務員" onClick={() => {
        dialog.current?.showModal();
        void refresh();
      }} className="flex items-center gap-1.5 rounded-full bg-slate-900 px-3 py-2.5 text-xs font-bold text-white">
        <BellRing size={15} />呼叫服務員{active.length > 0 && ` (${active.length})`}
      </button>
      <dialog ref={dialog} aria-label="桌邊服務" className="fixed inset-0 m-auto max-h-[85dvh] w-[92%] max-w-sm rounded-3xl bg-white p-5 text-slate-900 shadow-2xl backdrop:bg-slate-950/50">
        <header className="flex items-center justify-between">
          <h2 className="text-lg font-bold">{tableCode} 桌 · 桌邊服務</h2>
          <button aria-label="關閉服務" className="rounded-full bg-slate-100 p-2" onClick={() => dialog.current?.close()}><X size={18} /></button>
        </header>
        <label className="mt-4 block text-sm font-semibold">服務備註
          <input value={note} className="my-2 w-full rounded-xl border border-slate-200 p-3 font-normal" maxLength={80}
            placeholder="選填，例如需要兩副餐具" onChange={e => setNote(e.target.value)} />
        </label>
        <p className="mb-2 text-xs text-slate-500">點選即通知外場。呼叫結帳不會自動扣款。</p>
        <div className="grid grid-cols-2 gap-2">
          {(Object.keys(services) as ServiceRequest['kind'][]).map(kind => (
            <button key={kind} disabled={busy || active.some(item => item.kind === kind)}
              aria-label={`送出${services[kind]}需求`} onClick={() => send(kind)}
              className="rounded-xl bg-orange-600 py-3 font-bold text-white disabled:bg-slate-300">{services[kind]}</button>
          ))}
        </div>
        {error && <p role="alert" className="mt-2 text-sm text-rose-700">{error}</p>}
        <h3 className="mb-2 mt-5 text-sm font-bold">本桌服務紀錄</h3>
        <div aria-live="polite" className="divide-y divide-slate-100 text-sm">
          {!requests.length && <p className="text-slate-500">目前沒有呼叫紀錄</p>}
          {requests.map(request => (
            <div key={request.id} className="flex items-center gap-2 py-2">
              <div className="min-w-0 flex-1 break-all">
                <b>{services[request.kind]}</b> · {dayjs(request.created_at).format('HH:mm')}
                <p className="text-xs text-slate-500">{request.note}</p>
              </div>
              <span className={activeRequest(request) ? 'font-semibold text-orange-700' : 'text-slate-500'}>{serviceStatus[request.status]}</span>
              {request.status === 'PENDING' && <button disabled={busy} className="rounded-lg bg-slate-100 p-2" onClick={() => send(request.kind, request.id)}>撤回</button>}
            </div>
          ))}
        </div>
      </dialog>
    </>
  );
}
