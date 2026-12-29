import type { CheckoutReceipt } from '../types';

// 將付款代碼轉為可顯示在收據上的名稱。
export const methods = { CASH: '現金', CARD: '信用卡', LINE_PAY: 'LINE Pay' };
/**
 * 格式化一張收據的所有付款方式與各自金額。
 * @param receipt 含分帳付款明細的收據
 */
export function paymentText(receipt: CheckoutReceipt) {
  return receipt.tenders.map(/* 逐筆列出收款方式與金額 */ t => methods[t.method] + ' ' + t.amount).join(' ＋ ');
}
