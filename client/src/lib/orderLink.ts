import type { PosTable } from '../types';

/**
 * 組合可供 QR Code 和一般連結共用的點餐網址。
 * 把桌次憑證放在片段中，掃碼時不讓它進入入口伺服器的網址紀錄。
 * @param table 含桌號與本次用餐憑證的桌位
 */
export function orderLink(table: Pick<PosTable, 'table_code' | 'session_token'>) {
  // 沿用目前網域和通訊協定，讓手機可使用相同入口。
  const url = new URL('/order/' + encodeURIComponent(table.table_code), window.location.origin);
  url.hash = new URLSearchParams({ token: table.session_token }).toString();
  return url.href;
}
