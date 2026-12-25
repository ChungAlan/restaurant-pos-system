import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import axios from 'axios';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';
import type { OrderItemRecord, OrderRecord, Station } from '../../types';

export function useKitchenOrders(station: Station | undefined, onNewOrder: () => void) {
  const { api, socket } = useStaff();
  const [orders, setOrders] = useState<OrderRecord[]>();
  const [connected, setConnected] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<number[]>([]);
  const [message, setMessage] = useState('');
  const begin = useLatestRequest();
  const chime = useEffectEvent(onNewOrder);
  const refresh = useCallback(async () => {
    const signal = begin();
    try {
      const { data } = await api.get<{ orders: OrderRecord[] }>('/api/orders/active', { params: { station }, signal, timeout: 10000 });
      if (!signal.aborted) {
        setOrders(data.orders);
        setFailed(false);
      }
    } catch {
      if (!signal.aborted) {
        setFailed(true);
      }
    }
  }, [begin, api, station]);

  useEffect(() => {
    const room = station ? 'kitchen:' + station : 'kitchen';
    let active = true;
    let subscribed = false;
    let retry: number | undefined;
    const subscribe = () => {
      window.clearTimeout(retry);
      socket.timeout(5000).emit('join_room', room, (err: Error | null, ok: boolean) => {
        if (!active || !socket.connected) {
          return;
        }
        subscribed = !err && ok;
        setConnected(subscribed);
        // 訂閱完成後再讀完整快照，補回斷線、換站期間錯過的進度。
        void refresh();
        if (!subscribed) {
          retry = window.setTimeout(subscribe, 5000);
        }
      });
    };
    const disconnect = () => {
      window.clearTimeout(retry);
      subscribed = false;
      setConnected(false);
    };
    const incoming = () => {
      if (subscribed) {
        chime();
        void refresh();
      }
    };
    socket.on('connect', subscribe);
    socket.on('connect_error', refresh);
    socket.on('disconnect', disconnect);
    socket.on('new_order', incoming);
    socket.on('order_status_updated', refresh);
    if (socket.connected) {
      subscribe();
    }
    return () => {
      active = false;
      window.clearTimeout(retry);
      socket.off('connect', subscribe);
      socket.off('connect_error', refresh);
      socket.off('disconnect', disconnect);
      socket.off('new_order', incoming);
      socket.off('order_status_updated', refresh);
    };
  }, [socket, station, refresh]);

  useEffect(() => {
    if (connected && !failed) {
      return;
    }
    const timer = window.setInterval(refresh, 15000);
    return () => window.clearInterval(timer);
  }, [connected, failed, refresh]);

  async function advance(order: OrderRecord, item?: OrderItemRecord) {
    const path = item ? `/items/${item.id}` : '';
    const expectedStatus = item?.status ?? order.status;
    setBusy(ids => [...ids, order.id]);
    setMessage('');
    try {
      await api.patch(`/api/orders/${order.id}${path}/status`, {
        status: expectedStatus === 'PENDING' ? 'PREPARING' : 'READY', expectedStatus,
      }, { timeout: 10000 });
    } catch (err) {
      setMessage(axios.isAxiosError(err) && err.response?.data?.message || '更新失敗，請重新同步並確認訂單狀態');
    } finally {
      await refresh();
      setBusy(ids => ids.filter(id => id !== order.id));
    }
  }

  function sync() {
    setMessage('');
    void refresh();
  }

  return { orders, connected, failed, busy, message, sync, advance };
}
