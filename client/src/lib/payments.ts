import type { CheckoutReceipt } from '../types';

export const methods = { CASH: '現金', CARD: '信用卡', LINE_PAY: 'LINE Pay' };
export function paymentText(receipt: CheckoutReceipt) {
  return receipt.tenders.map(t => methods[t.method] + ' ' + t.amount).join(' ＋ ');
}
