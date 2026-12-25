import type { PosTable } from '../types';

// 把桌次憑證放在片段中，掃碼時不讓它進入入口伺服器的網址紀錄。
export function orderLink(table: Pick<PosTable, 'table_code' | 'session_token'>) {
  const url = new URL('/order/' + encodeURIComponent(table.table_code), window.location.origin);
  url.hash = new URLSearchParams({ token: table.session_token }).toString();
  return url.href;
}
