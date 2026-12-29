import { io } from 'socket.io-client';

/**
 * 建立使用目前網站入口的即時連線，交由頁面決定何時連線。
 * 各工作台有獨立的登入與連線，避免切換頁面時沿用上一次的身分。
 * @param auth 握手時送出的員工身分或顧客桌次資料
 */
export function createSocket(auth: Record<string, string>) {
  return io({
    path: '/socket.io',
    auth,
    forceNew: true,
    autoConnect: false,
    reconnection: true,
    reconnectionDelay: 1000,
  });
}
