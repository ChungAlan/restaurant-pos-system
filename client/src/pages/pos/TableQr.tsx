import { useRef } from 'react';
import { ExternalLink, QrCode, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { orderLink } from '../../lib/orderLink';
import type { PosTable } from '../../types';

/** 依 table 目前的用餐憑證產生手機點餐連結及 QR Code。 */
export default function TableQr({ table }: { table: PosTable }) {
  const dialog = useRef<HTMLDialogElement>(null); // 控制桌邊掃碼視窗的參照。
  const href = orderLink(table); // 本次用餐專用的點餐網址。
  // 辨識手機無法直接連入的本機網址。
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={/* 開啟這桌的掃碼視窗 */ () => dialog.current?.showModal()}
        className="flex items-center gap-2 rounded-xl bg-white px-3 py-2.5 text-sm font-bold text-slate-900 hover:bg-orange-50"
      >
        <QrCode className="size-4" />
        顯示點餐碼
      </button>
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-1.5 rounded-xl px-3 py-2.5 text-sm font-semibold text-white hover:bg-white/10"
      >
        <ExternalLink className="size-4" />
        開啟點餐頁
      </a>
      <dialog
        ref={dialog}
        aria-labelledby="table-qr-heading"
        className="m-auto w-[min(92vw,26rem)] rounded-3xl bg-white p-6 text-center text-slate-900 shadow-xl backdrop:bg-slate-950/70"
      >
        <form method="dialog" className="absolute right-3 top-3">
          <button aria-label="關閉點餐碼" className="rounded-full p-2 text-slate-600 hover:bg-slate-100">
            <X className="size-5" />
          </button>
        </form>
        <p className="text-sm font-bold tracking-widest text-orange-700">饗味小館</p>
        <h2 id="table-qr-heading" className="mt-2 text-3xl font-extrabold">{table.table_code} 桌</h2>
        <QRCodeSVG
          role="img"
          aria-label={table.table_code + ' 桌點餐碼'}
          value={href}
          size={336}
          level="M"
          marginSize={4}
          className="mx-auto my-2 h-auto max-w-full"
        />
        {local ? (
          <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
            這是本機網址。請從公開的 HTTPS 網址登入收銀台，再讓顧客用手機掃碼。
          </p>
        ) : (
          <p className="text-lg font-bold">打開手機相機，掃碼點餐</p>
        )}
        <p className="mt-2 text-sm text-slate-500">限本次用餐使用，清桌後失效。</p>
      </dialog>
    </div>
  );
}
