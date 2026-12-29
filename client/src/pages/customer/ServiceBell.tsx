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

/** 用 tableCode 和 token 識別桌次，顯示 requests 紀錄，透過 newId 建立請求編號，操作後以 refresh 同步。 */
export default function ServiceBell({ tableCode, token, requests, refresh, newId }: Props) {
  const dialog = useRef<HTMLDialogElement>(null); // 控制服務呼叫視窗的參照。
  // 上次送出的內容和編號，供網路異常時重試。
  const retry = useRef<{ key: string; id: string } | null>(null);
  const [note, setNote] = useState(''); // 提供給外場的補充說明。
  const [busy, setBusy] = useState(false); // 等待服務請求完成時防止連點。
  const [error, setError] = useState(''); // 呼叫失敗或尚未收到回覆的提示。
  const active = requests.filter(activeRequest); // 仍待外場處理的服務需求。
  /**
   * 建立或取消本桌服務需求，相同內容重試時沿用編號。
   * @param kind 要請求的服務類別
   * @param cancelId 要取消的紀錄編號，新增時省略
   */
  async function send(kind: ServiceRequest['kind'], cancelId?: number) {
    setBusy(true);
    setError('');
    // 本桌專用的服務請求路徑。
    const path = '/api/tables/' + encodeURIComponent(tableCode) + '/requests';
    try {
      if (cancelId) {
        await axios.post(path + '/' + cancelId + '/cancel', { sessionToken: token }, { timeout: 10000 });
      } else {
        const key = JSON.stringify([kind, note]); // 由類別和備註判斷是否為同一次重試。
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
      <button aria-label="呼叫服務員" onClick={/* 開啟呼叫視窗 */ () => {
        dialog.current?.showModal();
        void refresh();
      }} className="flex items-center gap-1.5 rounded-full bg-slate-900 px-3 py-2.5 text-xs font-bold text-white">
        <BellRing size={15} />呼叫服務員{active.length > 0 && ` (${active.length})`}
      </button>
      <dialog ref={dialog} aria-label="桌邊服務" className="fixed inset-0 m-auto max-h-[85dvh] w-[92%] max-w-sm rounded-3xl bg-white p-5 text-slate-900 shadow-2xl backdrop:bg-slate-950/50">
        <header className="flex items-center justify-between">
          <h2 className="text-lg font-bold">{tableCode} 桌 · 桌邊服務</h2>
          <button aria-label="關閉服務" className="rounded-full bg-slate-100 p-2"
            onClick={/* 關閉服務視窗 */ () => dialog.current?.close()}><X size={18} /></button>
        </header>
        <label className="mt-4 block text-sm font-semibold">服務備註
          <input value={note} className="my-2 w-full rounded-xl border border-slate-200 p-3 font-normal" maxLength={80}
            placeholder="選填，例如需要兩副餐具" onChange={/* 修改服務備註 */ e => setNote(e.target.value)} />
        </label>
        <p className="mb-2 text-xs text-slate-500">點選即通知外場。呼叫結帳不會自動扣款。</p>
        <div className="grid grid-cols-2 gap-2">
          {(Object.keys(services) as ServiceRequest['kind'][]).map(/* 呈現可請求的服務類別 */ kind => (
            <button key={kind} disabled={busy || active.some(/* 同類服務尚未完成時停用重複呼叫 */ item => item.kind === kind)}
              aria-label={`送出${services[kind]}需求`} onClick={/* 送出選取的服務類別 */ () => send(kind)}
              className="rounded-xl bg-orange-600 py-3 font-bold text-white disabled:bg-slate-300">{services[kind]}</button>
          ))}
        </div>
        {error && <p role="alert" className="mt-2 text-sm text-rose-700">{error}</p>}
        <h3 className="mb-2 mt-5 text-sm font-bold">本桌服務紀錄</h3>
        <div aria-live="polite" className="divide-y divide-slate-100 text-sm">
          {!requests.length && <p className="text-slate-500">目前沒有呼叫紀錄</p>}
          {requests.map(/* 顯示各次呼叫與處理進度 */ request => (
            <div key={request.id} className="flex items-center gap-2 py-2">
              <div className="min-w-0 flex-1 break-all">
                <b>{services[request.kind]}</b> · {dayjs(request.created_at).format('HH:mm')}
                <p className="text-xs text-slate-500">{request.note}</p>
              </div>
              <span className={activeRequest(request) ? 'font-semibold text-orange-700' : 'text-slate-500'}>{serviceStatus[request.status]}</span>
              {request.status === 'PENDING' && <button disabled={busy} className="rounded-lg bg-slate-100 p-2"
              onClick={/* 取消這筆尚未受理的需求 */ () => send(request.kind, request.id)}>撤回</button>}
            </div>
          ))}
        </div>
      </dialog>
    </>
  );
}
