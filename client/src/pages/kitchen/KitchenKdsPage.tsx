import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import dayjs from 'dayjs';
import {
  ArrowLeft,
  BellRing,
  CheckCircle2,
  ChefHat,
  Clock,
  Flame,
  RefreshCw,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';
import type { OrderRecord } from '../../types';

// 用瀏覽器原生 Web Audio API 產生兩音階「叮咚」提示音，免外部音檔
function playNewOrderChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes = [
      { freq: 880, start: 0, duration: 0.16 },
      { freq: 1174.66, start: 0.14, duration: 0.28 },
    ];

    notes.forEach(({ freq, start, duration }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + start);
      gain.gain.setValueAtTime(0.18, now + start);
      gain.gain.exponentialRampToValueAtTime(0.001, now + start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + start);
      osc.stop(now + start + duration);
    });
  } catch {
    // 瀏覽器阻擋自動播放時略過
  }
}

export default function KitchenKdsPage() {
  const { user, api, socket, logout } = useStaff();
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [isConnected, setIsConnected] = useState(socket.connected);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [updatingId, setUpdatingId] = useState<number | null>(null);
  const [nowTs, setNowTs] = useState(() => Date.now());
  const soundEnabledRef = useRef(soundEnabled);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const beginFetch = useLatestRequest();
  const fetchActiveOrders = useCallback(async () => {
    const signal = beginFetch();
    try {
      const res = await api.get<{ orders: OrderRecord[] }>('/api/orders/active', { signal });
      if (!signal.aborted) {
        setOrders(res.data.orders || []);
      }
    } catch (err) {
      if (!signal.aborted) {
        console.error('Failed to fetch KDS orders:', err);
      }
    }
  }, [api, beginFetch]);

  // 每 5 秒刷新一次等待時間顯示
  useEffect(() => {
    const timer = setInterval(() => setNowTs(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  // 連線 Socket.IO 與斷線重連補單機制
  useEffect(() => {
    const handleConnect = () => {
      setIsConnected(true);
      // 先確認已加入，再補抓斷線期間的訂單，避免訂閱前的空窗。
      socket.emit('join_room', 'kitchen', fetchActiveOrders);
    };

    const handleDisconnect = () => {
      setIsConnected(false);
    };

    // 並行操作時，依最新的伺服器快照呈現，避免舊回應蓋過新單或讓取消單復活。
    const handleNewOrder = () => {
      void fetchActiveOrders();
      if (soundEnabledRef.current) {
        playNewOrderChime();
      }
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('new_order', handleNewOrder);
    socket.on('order_status_updated', fetchActiveOrders);

    socket.on('connect_error', fetchActiveOrders);

    return () => {
      socket.off('connect', handleConnect);
      socket.off('connect_error', fetchActiveOrders);
      socket.off('disconnect', handleDisconnect);
      socket.off('new_order', handleNewOrder);
      socket.off('order_status_updated', fetchActiveOrders);
    };
  }, [fetchActiveOrders, socket]);

  const handleChangeStatus = async (order: OrderRecord, nextStatus: 'PREPARING' | 'READY') => {
    setUpdatingId(order.id);
    try {
      await api.patch(`/api/orders/${order.id}/status`, { status: nextStatus, expectedStatus: order.status });
    } catch (err) {
      console.error('Status update failed:', err);
      alert(axios.isAxiosError(err) && err.response?.data?.message || '請先核對最新的訂單狀態');
    } finally {
      await fetchActiveOrders();
      setUpdatingId(null);
    }
  };

  const pendingOrders = useMemo(() => orders.filter((o) => o.status === 'PENDING'), [orders]);
  const preparingOrders = useMemo(() => orders.filter((o) => o.status === 'PREPARING'), [orders]);
  const readyOrders = useMemo(() => orders.filter((o) => o.status === 'READY'), [orders]);

  const formatWaitMinutes = (createdAt: string) => {
    const mins = Math.max(0, Math.floor((nowTs - new Date(createdAt).getTime()) / 60000));
    return mins;
  };

  const renderOrderCard = (
    order: OrderRecord,
    actionLabel: string,
    nextStatus: 'PREPARING' | 'READY' | null,
    btnColor: string
  ) => {
    const waitMins = formatWaitMinutes(order.created_at);
    const isOverdue = waitMins >= 10 && order.status !== 'READY';

    return (
      <div
        key={order.id}
        className={`rounded-2xl bg-slate-800 border-2 p-4 space-y-3 shadow-md transition ${
          isOverdue ? 'border-rose-500' : 'border-slate-700'
        }`}
      >
        {/* 卡片標頭：桌號與等待時間 */}
        <div className="flex items-center justify-between border-b border-slate-700 pb-2.5">
          <div className="flex items-center gap-2">
            <span className="px-3 py-1 rounded-lg bg-orange-500 text-white font-extrabold text-lg">
              {order.table_code || '外帶'}
            </span>
            <div>
              <p className="break-all text-xs font-mono text-slate-400">{order.order_no}</p>
              <p className="text-xs text-slate-400">{dayjs(order.created_at).format('HH:mm:ss')}</p>
            </div>
          </div>

          <div
            className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold ${
              isOverdue
                ? 'bg-rose-500/20 text-rose-300 animate-pulse'
                : 'bg-slate-700 text-slate-300'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>{waitMins} 分</span>
          </div>
        </div>

        {/* 餐點明細（大字體方便內場遠距離閱讀） */}
        <ul className="space-y-2">
          {order.items.map((item, idx) => (
            <li
              key={item.id ?? idx}
              className="flex items-center justify-between text-base text-slate-100"
            >
              <span className="font-semibold">{item.item_name_snapshot}</span>
              <span className="px-2.5 py-0.5 rounded-md bg-slate-700 text-amber-300 font-bold">
                × {item.quantity}
              </span>
            </li>
          ))}
        </ul>

        {/* 顧客備註 */}
        {order.note && (
          <div className="rounded-xl bg-amber-500/15 border border-amber-500/30 px-3 py-2 text-sm text-amber-200 font-medium">
            備註：{order.note}
          </div>
        )}

        {nextStatus ? (
          <button
            onClick={() => handleChangeStatus(order, nextStatus)}
            disabled={updatingId === order.id}
            className={`w-full py-3 rounded-xl font-bold text-base text-white transition disabled:opacity-50 ${btnColor}`}
          >
            {updatingId === order.id ? '更新中...' : actionLabel}
          </button>
        ) : (
          <p className="text-sm text-center font-semibold text-emerald-300">{actionLabel}</p>
        )}
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* 頂部狀態列 */}
      <header className="bg-slate-900 border-b border-slate-800 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Link
            to="/"
            className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
            title="返回首頁"
          >
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <ChefHat className="w-7 h-7 text-orange-400" />
          <div>
            <h1 className="text-xl font-bold tracking-wide">廚房內場看板（KDS）</h1>
            <p className="text-xs text-slate-400">內場 {user.displayName}（{user.username}）</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* 連線狀態指示燈 */}
          <span
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold ${
              isConnected
                ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                : 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
            }`}
          >
            {isConnected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            {isConnected ? '即時連線中' : '斷線重連中...'}
          </span>

          {/* 進單音效開關（點擊同時可解鎖瀏覽器音訊權限） */}
          <button
            onClick={() => {
              const next = !soundEnabled;
              setSoundEnabled(next);
              if (next) {
                playNewOrderChime();
              }
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition ${
              soundEnabled
                ? 'bg-slate-800 border-slate-700 text-amber-300 hover:bg-slate-700'
                : 'bg-slate-900 border-slate-800 text-slate-500'
            }`}
          >
            {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
            {soundEnabled ? '進單音效：開' : '進單音效：靜音'}
          </button>

          {/* 手動重新整理 */}
          <button
            onClick={fetchActiveOrders}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 transition"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            重新同步
          </button>
          <button onClick={logout} className="rounded-xl px-3 py-2 text-xs font-semibold bg-slate-800 text-rose-300 hover:bg-slate-700">
            登出
          </button>
        </div>
      </header>

      {/* 三欄式訂單看板 */}
      <main className="flex-1 p-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* 欄 1：待接單 */}
        <section className="bg-slate-900/70 rounded-3xl border border-slate-800 p-4 flex flex-col gap-4">
          <div className="flex items-center justify-between px-1">
            <h2 className="font-bold text-amber-400 flex items-center gap-2 text-lg">
              <BellRing className="w-5 h-5" />
              待接單
            </h2>
            <span className="px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-sm font-bold">
              {pendingOrders.length}
            </span>
          </div>
          <div className="space-y-4">
            {pendingOrders.length === 0 ? (
              <p className="text-center text-slate-600 py-12 text-sm">目前沒有新進訂單</p>
            ) : (
              pendingOrders.map((o) =>
                renderOrderCard(o, '開始製作', 'PREPARING', 'bg-blue-600 hover:bg-blue-500')
              )
            )}
          </div>
        </section>

        {/* 欄 2：製作中 */}
        <section className="bg-slate-900/70 rounded-3xl border border-slate-800 p-4 flex flex-col gap-4">
          <div className="flex items-center justify-between px-1">
            <h2 className="font-bold text-blue-400 flex items-center gap-2 text-lg">
              <Flame className="w-5 h-5" />
              製作中
            </h2>
            <span className="px-2.5 py-0.5 rounded-full bg-blue-500/20 text-blue-300 text-sm font-bold">
              {preparingOrders.length}
            </span>
          </div>
          <div className="space-y-4">
            {preparingOrders.length === 0 ? (
              <p className="text-center text-slate-600 py-12 text-sm">目前沒有烹調中的餐點</p>
            ) : (
              preparingOrders.map((o) =>
                renderOrderCard(o, '製作完成（通知出餐）', 'READY', 'bg-emerald-600 hover:bg-emerald-500')
              )
            )}
          </div>
        </section>

        {/* 欄 3：待出餐 */}
        <section className="bg-slate-900/70 rounded-3xl border border-slate-800 p-4 flex flex-col gap-4">
          <div className="flex items-center justify-between px-1">
            <h2 className="font-bold text-emerald-400 flex items-center gap-2 text-lg">
              <CheckCircle2 className="w-5 h-5" />
              待外場出餐
            </h2>
            <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-sm font-bold">
              {readyOrders.length}
            </span>
          </div>
          <div className="space-y-4">
            {readyOrders.length === 0 ? (
              <p className="text-center text-slate-600 py-12 text-sm">所有餐點皆已出餐</p>
            ) : (
              readyOrders.map((o) =>
                renderOrderCard(o, '等待外場確認送餐', null, '')
              )
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
