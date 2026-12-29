import { useState } from 'react';
import type { CheckoutReceipt } from '../../types';
import { methods } from '../../lib/payments';

export type Split = Pick<CheckoutReceipt, 'amountPaid' | 'discount'> & { tenders?: CheckoutReceipt['tenders'] };

/** 依 total 計算折抵後應收，busy 時禁止重送，金額核對後由 pay 結帳。 */
export default function SplitBill({ total, busy, pay }: { total: number; busy: boolean; pay: (split: Split) => void }) {
  const [discount, setDiscount] = useState('0'); // 收銀員輸入的折抵金額，單位為元。
  // 每一筆的付款方式與金額文字。
  const [parts, setParts] = useState([{ method: 'CASH', value: '' }, { method: 'CASH', value: '' }]);
  const due = Math.round(total * 100) - Math.round(Number(discount) * 100); // 折抵後應收的整數分。
  // 全額折抵時不送出分帳明細，須略過畫面已隱藏的舊金額，否則無法收款。
  const left = due === 0 ? 0 : due - parts.reduce(/* 逐筆換算成分後加總 */ (sum, row) => sum + Math.round(Number(row.value) * 100), 0);
  /**
   * 以整數分均分金額，餘數依序補給前幾筆。
   * @param count 要分配的付款筆數
   */
  function distribute(count: number) {
    setParts(Array.from({ length: count }, /* 依序分配餘數並保留原付款方式 */ (_, i) => ({
      method: parts[i]?.method ?? 'CASH',
      value: String((Math.floor(due / count) + Number(i < due % count)) / 100),
    })));
  }
  return (
    <form className="space-y-3 rounded-2xl border border-orange-200 bg-orange-50 p-3 text-sm"
      onSubmit={/* 剩餘金額歸零才提交 */ event => {
      event.preventDefault();
      if (!busy && left === 0) {
        pay({ discount: Number(discount), amountPaid: due / 100,
          tenders: due ? parts.map(/* 轉成後端的付款明細格式 */ p => ({ method: p.method as keyof typeof methods, amount: Number(p.value) })) : undefined });
      }
    }}>
      <label className="flex flex-wrap items-center gap-2 font-semibold">折抵金額
        <input aria-label="折抵金額" className="w-28 rounded-lg border border-orange-200 bg-white p-2" type="number"
          min="0" step="0.01" max={total} required value={discount} onChange={/* 更新折抵金額 */ e => setDiscount(e.target.value)} />
      </label>
      <strong className="block">折抵後應收 NT$ {due / 100}</strong>
      {due > 0 && <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <select aria-label="分帳筆數" className="rounded-lg bg-white p-2" value={parts.length}
            onChange={/* 依新筆數重新分配 */ e => distribute(Number(e.target.value))}>
            {Array.from({ length: 30 }, /* 建立一至三十筆的選項 */ (_, i) => <option key={i} value={i+1}>{i+1} 筆</option>)}
          </select>
          <button type="button" className="p-2 font-bold text-orange-800"
            onClick={/* 以目前筆數重新均分 */ () => distribute(parts.length)}>平均分配</button>
        </div>
        {parts.map(/* 顯示各筆付款欄位 */ (row, i) => (
          <div className="flex items-center gap-2" key={i}>
            <span>{i+1}</span>
            <select className="rounded-lg bg-white p-2" aria-label={`第 ${i+1} 筆方式`} value={row.method}
              onChange={/* 只更新該筆付款方式 */ e => setParts(parts.with(i, { ...row, method: e.target.value }))}>
              {Object.entries(methods).map(/* 列出可用付款方式 */ ([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
            <input className="min-w-0 flex-1 rounded-lg bg-white p-2" aria-label={`第 ${i+1} 筆金額`} type="number"
              min="0.01" step="0.01" required value={row.value}
              onChange={/* 保留其他筆的輸入內容 */ e => setParts(parts.with(i, { ...row, value: e.target.value }))} />
          </div>
        ))}
        <p className="text-xs text-slate-600">請輸入各筆淨收金額。尚差 NT$ {left / 100}</p>
      </>}
      <button className="w-full rounded-xl bg-orange-600 py-3 font-bold text-white disabled:bg-slate-300"
        disabled={busy || left !== 0 || due < 0}>確認分帳收款</button>
    </form>
  );
}
