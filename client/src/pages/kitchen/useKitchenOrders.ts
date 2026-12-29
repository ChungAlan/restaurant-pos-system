import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import axios from 'axios';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';
import type { OrderItemRecord, OrderRecord, Station } from '../../types';

/**
 * 同步內場訂單並管理即時連線與斷線補查。
 * @param station 要訂閱的站別，未指定時接收全廚房訂單
 * @param onNewOrder 已訂閱的工作站收到新單時執行的通知
 */
export function useKitchenOrders(station: Station | undefined, onNewOrder: () => void) {
  const { api, socket } = useStaff(); // 已登入的 API 和即時連線。
  const [orders, setOrders] = useState<OrderRecord[]>(); // 目前工作站的訂單清單。
  const [connected, setConnected] = useState(false); // 伺服器是否已確認訂閱。
  const [failed, setFailed] = useState(false); // 最近一次同步是否失敗。
  const [busy, setBusy] = useState<number[]>([]); // 正在更新的訂單編號，避免同單連點。
  const [message, setMessage] = useState(''); // 進度異動失敗的提示。
  const begin = useLatestRequest(); // 取消已過時查詢的控制函式。
  const chime = useEffectEvent(onNewOrder); // 使用最新音效設定且不用重新訂閱的事件處理器。
  /** 讀取最新訂單並防止較慢的回應覆蓋新狀態。 */
  const refresh = useCallback(async () => {
    const signal = begin(); // 本次讀取的中止訊號。
    try {
      // 此工作站的訂單快照。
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

  // 進入工作站時建立事件訂閱。
  useEffect(() => {
    const room = station ? 'kitchen:' + station : 'kitchen'; // 全廚房或指定工作站的頻道。
    let active = true;
    let subscribed = false;
    let retry: number | undefined;
    /** 向伺服器確認工作站訂閱，失敗時安排重試。 */
    const subscribe = () => {
      window.clearTimeout(retry);
      // 檢查訂閱逾時或拒絕，成功後補讀訂單。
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
    /** 清除訂閱和待重試狀態，改由定時查詢補足。 */
    const disconnect = () => {
      window.clearTimeout(retry);
      subscribed = false;
      setConnected(false);
    };
    /** 只為已確認訂閱後的新單播放提示並重讀訂單。 */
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
    // 離開工作站時清除重試與監聽。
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

  // 即時連線或同步失敗時啟動輪詢。
  useEffect(() => {
    if (connected && !failed) {
      return;
    }
    const timer = window.setInterval(refresh, 15000); // 連線異常時每十五秒補查一次。
    // 恢復連線或離開時停止輪詢。
    return () => window.clearInterval(timer);
  }, [connected, failed, refresh]);

  /**
   * 帶入畫面上的原進度送出異動，無論成功與否都重新核對。
   * @param order 要更新的訂單
   * @param item 單獨處理的品項，省略時操作整單
   */
  async function advance(order: OrderRecord, item?: OrderItemRecord) {
    const path = item ? `/items/${item.id}` : ''; // 逐項操作才在路徑加入明細編號。
    const expectedStatus = item?.status ?? order.status; // 傳回目前所見狀態，讓伺服器辨識多人操作衝突。
    // 保留其他處理中的訂單。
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
      // 只解除本次操作的鎖定。
      setBusy(ids => ids.filter(/* 排除已同步完的訂單編號 */ id => id !== order.id));
    }
  }

  /** 清除舊錯誤並手動同步。 */
  function sync() {
    setMessage('');
    void refresh();
  }

  return { orders, connected, failed, busy, message, sync, advance };
}
