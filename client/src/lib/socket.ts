import { io } from 'socket.io-client';

// 各工作台有獨立的登入與連線，避免切換頁面時沿用上一次的身分。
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
