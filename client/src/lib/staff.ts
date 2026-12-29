import { createContext, useContext } from 'react';
import type { AxiosInstance } from 'axios';
import type { Socket } from 'socket.io-client';

export type Role = 'KITCHEN' | 'CASHIER' | 'ADMIN';

export interface StaffSession {
  user: { id: number; username: string; displayName: string; role: Role };
  sessionId: string;
}

interface StaffContextValue {
  user: StaffSession['user'];
  api: AxiosInstance;
  socket: Socket;
  logout: () => Promise<void>;
}

// 登入後才提供的工作台共用資料。
export const StaffContext = createContext<StaffContextValue | null>(null);

/** 讀取目前工作台的員工與連線，在登入範圍外使用時明確報錯。 */
export function useStaff() {
  const staff = useContext(StaffContext); // 離此元件最近的登入工作台內容。
  if (!staff) {
    throw new Error('此頁面需要登入工作台');
  }
  return staff;
}
