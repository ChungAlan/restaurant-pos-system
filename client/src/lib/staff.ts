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

export const StaffContext = createContext<StaffContextValue | null>(null);

export function useStaff() {
  const staff = useContext(StaffContext);
  if (!staff) {
    throw new Error('此頁面需要登入工作台');
  }
  return staff;
}
