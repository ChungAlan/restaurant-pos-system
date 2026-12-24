import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import dayjs from 'dayjs';
import {
  ArrowLeft,
  Banknote,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  Receipt,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Sparkles,
  Users,
  Utensils,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { socket } from '../../lib/socket';
import type { CheckoutReceipt, PosTable, TableStatus } from '../../types';

const TABLE_STATUS_STYLE: Record<
  TableStatus,
  { label: string; card: string; badge: string }
> = {
  AVAILABLE: {
    label: '空桌可用',
    card: 'bg-white border-slate-200 hover:border-emerald-400',
    badge: 'bg-emerald-100 text-emerald-700',
  },
  OCCUPIED: {
    label: '用餐中',
    card: 'bg-orange-50/70 border-orange-300 hover:border-orange-500',
    badge: 'bg-orange-100 text-orange-700',
  },
  NEEDS_CLEANING: {
    label: '待清潔重置',
    card: 'bg-sky-50/80 border-sky-300 hover:border-sky-500',
    badge: 'bg-sky-100 text-sky-700',
  },
};

const ORDER_STATUS_TEXT: Record<string, { text: string; color: string }> = {
  PENDING: { text: '待接單', color: 'bg-amber-100 text-amber-800' },
  PREPARING: { text: '製作中', color: 'bg-blue-100 text-blue-800' },
  READY: { text: '可出餐', color: 'bg-emerald-100 text-emerald-800' },
  SERVED: { text: '已上菜', color: 'bg-slate-200 text-slate-700' },
};

const PAYMENT_METHOD_LABEL: Record<'CASH' | 'CARD' | 'LINE_PAY', string> = {
  CASH: '現金付款',
  CARD: '信用卡',
  LINE_PAY: 'LINE Pay',
};

export default function PosCashierPage() {
  const [tables, setTables] = useState<PosTable[]>([]);
  const [selectedTableId, setSelectedTableId] = useState<number | null>(null);
  const [isConnected, setIsConnected] = useState(() => socket.connected);

  // 收銀結帳表單狀態
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'CARD' | 'LINE_PAY'>('CASH');
  const [cashInput, setCashInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [lastReceipt, setLastReceipt] = useState<CheckoutReceipt | null>(null);

  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const fetchTables = useCallback(async () => {
    try {
      const res = await axios.get<{ tables: PosTable[] }>('/api/pos/tables');
      const nextTables = res.data.tables || [];
      setTables(nextTables);
      setSelectedTableId((prev) => {
        if (prev !== null && nextTables.some((t) => t.id === prev)) {
          return prev;
        }
        return nextTables[0]?.id ?? null;
      });
    } catch (err) {
      console.error('Failed to fetch POS tables:', err);
    }
  }, []);

  // 初次載入與 Socket.IO 即時同步
  useEffect(() => {
    let cancelled = false;

    async function init() {
      if (cancelled) return;
      await fetchTables();
    }

    init();

    const handleConnect = () => {
      setIsConnected(true);
      socket.emit('join_room', 'pos');
      fetchTables();
    };

    const handleDisconnect = () => {
      setIsConnected(false);
    };

    const handleRealtimeRefresh = () => {
      fetchTables();
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('new_order', handleRealtimeRefresh);
    socket.on('order_status_updated', handleRealtimeRefresh);
    socket.on('table_updated', handleRealtimeRefresh);

    if (socket.connected) {
      socket.emit('join_room', 'pos');
    } else {
      socket.connect();
    }

    return () => {
      cancelled = true;
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('new_order', handleRealtimeRefresh);
      socket.off('order_status_updated', handleRealtimeRefresh);
      socket.off('table_updated', handleRealtimeRefresh);
    };
  }, [fetchTables]);

  const selectedTable = useMemo(
    () => tables.find((t) => t.id === selectedTableId) || null,
    [tables, selectedTableId]
  );

  // 頂部統計指標
  const summary = useMemo(() => {
    return {
      available: tables.filter((t) => t.status === 'AVAILABLE').length,
      occupied: tables.filter((t) => t.status === 'OCCUPIED').length,
      cleaning: tables.filter((t) => t.status === 'NEEDS_CLEANING').length,
      readyCount: tables.reduce((sum, t) => sum + t.ready_order_count, 0),
    };
  }, [tables]);

  // 找零即時試算
  const parsedCash = Number(cashInput);
  const unpaidTotal = selectedTable?.unpaid_total ?? 0;
  const isCashValid =
    paymentMethod !== 'CASH' ||
    (cashInput.trim() !== '' && Number.isFinite(parsedCash) && parsedCash >= unpaidTotal);
  const changePreview =
    paymentMethod === 'CASH' && isCashValid
      ? Math.round((parsedCash - unpaidTotal) * 100) / 100
      : 0;

  const handleSelectTable = (table: PosTable) => {
    setSelectedTableId(table.id);
    setPaymentMethod('CASH');
    setCashInput(table.unpaid_total > 0 ? String(table.unpaid_total) : '');
    setLastReceipt(null);
  };

  const handleMarkServed = async (orderId: number) => {
    try {
      await axios.patch(`/api/orders/${orderId}/status`, { status: 'SERVED' });
      showToast('已標記為上菜完成');
      await fetchTables();
    } catch (err) {
      console.error('Mark served failed:', err);
      showToast('更新上菜狀態失敗');
    }
  };

  const handleCheckout = async () => {
    if (!selectedTable || selectedTable.unpaid_total <= 0 || submitting) return;
    if (!isCashValid) {
      showToast('請輸入大於或等於應付總額的現金金額');
      return;
    }

    setSubmitting(true);
    try {
      const res = await axios.post<{ message: string; receipt: CheckoutReceipt }>(
        `/api/pos/tables/${selectedTable.id}/checkout`,
        {
          method: paymentMethod,
          amountPaid: paymentMethod === 'CASH' ? parsedCash : selectedTable.unpaid_total,
        }
      );

      setLastReceipt(res.data.receipt);
      setCashInput('');
      showToast(res.data.message);
      await fetchTables();
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.message) {
        showToast(err.response.data.message);
      } else {
        showToast('結帳失敗，請稍後再試');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleClearTable = async () => {
    if (!selectedTable || submitting) return;
    setSubmitting(true);
    try {
      const res = await axios.post<{ message: string }>(
        `/api/pos/tables/${selectedTable.id}/clear`
      );
      setLastReceipt(null);
      setCashInput('');
      showToast(res.data.message);
      await fetchTables();
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.message) {
        showToast(err.response.data.message);
      } else {
        showToast('清桌失敗，請稍後再試');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900 flex flex-col">
      {/* Toast 提示 */}
      {toastMsg && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 bg-slate-900 text-white text-sm px-4 py-2.5 rounded-full shadow-xl flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* 頂部導覽列 */}
      <header className="bg-white border-b border-slate-200 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Link
            to="/"
            className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 transition"
            title="返回首頁"
          >
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <Receipt className="w-7 h-7 text-orange-500" />
          <div>
            <h1 className="text-xl font-bold text-slate-900">外場收銀 POS 與桌位管理</h1>
            <p className="text-xs text-slate-500">
              即時桌況監控、同桌合併結帳找零、清桌重置 QR Code
            </p>
          </div>
        </div>

        {/* 桌況統計與連線狀態 */}
        <div className="flex flex-wrap items-center gap-2.5 text-xs font-semibold">
          <span className="px-3 py-1.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
            空桌 {summary.available}
          </span>
          <span className="px-3 py-1.5 rounded-full bg-orange-50 text-orange-700 border border-orange-200">
            用餐中 {summary.occupied}
          </span>
          <span className="px-3 py-1.5 rounded-full bg-sky-50 text-sky-700 border border-sky-200">
            待清潔 {summary.cleaning}
          </span>
          {summary.readyCount > 0 && (
            <span className="px-3 py-1.5 rounded-full bg-emerald-600 text-white animate-pulse">
              {summary.readyCount} 筆餐點待上菜
            </span>
          )}

          <span
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full border ${
              isConnected
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-rose-50 text-rose-700 border-rose-200'
            }`}
          >
            {isConnected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            {isConnected ? '即時同步中' : '重新連線中'}
          </span>

          <button
            onClick={fetchTables}
            className="flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </button>
        </div>
      </header>

      {/* 主內容：左側桌位圖 + 右側結帳與操作面板 */}
      <main className="flex-1 p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 max-w-7xl w-full mx-auto">
        {/* 左側：視覺化桌位圖 */}
        <section className="lg:col-span-7 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-slate-800">店內桌位平面圖</h2>
            <span className="text-xs text-slate-500">點擊桌位即可查看明細、結帳或清桌</span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-2 gap-4">
            {tables.map((table) => {
              const style = TABLE_STATUS_STYLE[table.status];
              const isSelected = table.id === selectedTable?.id;

              return (
                <button
                  key={table.id}
                  onClick={() => handleSelectTable(table)}
                  className={`text-left rounded-3xl border-2 p-5 transition relative shadow-xs ${
                    style.card
                  } ${isSelected ? 'ring-4 ring-orange-400/40 border-orange-500!' : ''}`}
                >
                  {/* 待出餐徽章 */}
                  {table.ready_order_count > 0 && (
                    <span className="absolute -top-2.5 right-4 px-2.5 py-1 rounded-full bg-emerald-600 text-white text-xs font-bold shadow flex items-center gap-1 animate-bounce">
                      <Utensils className="w-3 h-3" />
                      可出餐 ({table.ready_order_count})
                    </span>
                  )}

                  <div className="flex items-start justify-between mb-4">
                    <div>
                      <span className="text-3xl font-extrabold text-slate-900">
                        {table.table_code}
                      </span>
                      <div className="flex items-center gap-1 text-xs text-slate-500 mt-1">
                        <Users className="w-3.5 h-3.5" />
                        <span>{table.capacity} 人座</span>
                      </div>
                    </div>
                    <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${style.badge}`}>
                      {style.label}
                    </span>
                  </div>

                  <div className="pt-3 border-t border-slate-200/80 flex items-end justify-between">
                    <div>
                      <p className="text-xs text-slate-500">未結訂單數</p>
                      <p className="text-sm font-bold text-slate-800">{table.order_count} 筆</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-slate-500">累計應付</p>
                      <p className="text-xl font-extrabold text-orange-600">
                        NT$ {table.unpaid_total}
                      </p>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* 右側：收銀結帳與桌位詳情面板 */}
        <section className="lg:col-span-5">
          {!selectedTable ? (
            <div className="bg-white rounded-3xl border border-slate-200 p-10 text-center text-slate-400">
              請從左側選擇任一桌位
            </div>
          ) : (
            <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden flex flex-col">
              {/* 面板標頭 */}
              <div className="p-5 bg-slate-900 text-white flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-2xl font-extrabold">{selectedTable.table_code} 桌</h2>
                    <span
                      className={`text-xs font-bold px-2.5 py-0.5 rounded-full ${
                        TABLE_STATUS_STYLE[selectedTable.status].badge
                      }`}
                    >
                      {TABLE_STATUS_STYLE[selectedTable.status].label}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono mt-1">
                    QR Token: {selectedTable.session_token}
                  </p>
                </div>

                {/* 直接用此桌最新 Token 開啟顧客點餐頁（測試清桌重置超方便） */}
                <a
                  href={`/order/${selectedTable.table_code}?token=${selectedTable.session_token}`}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-white transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  開啟點餐頁
                </a>
              </div>

              <div className="p-5 space-y-5">
                {/* 剛完成結帳的收據回執 */}
                {lastReceipt && lastReceipt.tableCode === selectedTable.table_code && (
                  <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 space-y-2">
                    <div className="flex items-center gap-2 text-emerald-800 font-bold">
                      <CheckCircle2 className="w-5 h-5" />
                      <span>結帳完成收據（合併 {lastReceipt.orderCount} 筆訂單）</span>
                    </div>
                    <div className="text-sm text-emerald-900 space-y-1">
                      <div className="flex justify-between">
                        <span>付款方式</span>
                        <span className="font-semibold">
                          {PAYMENT_METHOD_LABEL[lastReceipt.method]}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span>應付總額</span>
                        <span className="font-semibold">NT$ {lastReceipt.totalDue}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>實收金額</span>
                        <span className="font-semibold">NT$ {lastReceipt.amountPaid}</span>
                      </div>
                      <div className="flex justify-between text-base font-extrabold pt-1 border-t border-emerald-200">
                        <span>應找零</span>
                        <span className="text-emerald-700">NT$ {lastReceipt.changeGiven}</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 本次用餐未結帳訂單明細 */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-700">
                      本次用餐帳單明細（{selectedTable.order_count} 筆）
                    </h3>
                    {selectedTable.unpaid_total > 0 && (
                      <span className="text-xs text-slate-500">結帳時將自動合併計算</span>
                    )}
                  </div>

                  {selectedTable.orders.length === 0 ? (
                    <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-6 text-center text-sm text-slate-400">
                      {selectedTable.status === 'NEEDS_CLEANING'
                        ? '本桌帳單皆已結清，請點擊下方按鈕完成清桌並重置 QR Code。'
                        : '此桌目前沒有進行中的訂單。'}
                    </div>
                  ) : (
                    <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                      {selectedTable.orders.map((order) => {
                        const badge = ORDER_STATUS_TEXT[order.status] || {
                          text: order.status,
                          color: 'bg-slate-100 text-slate-700',
                        };
                        return (
                          <div
                            key={order.id}
                            className="rounded-2xl border border-slate-200 p-3.5 space-y-2 bg-slate-50/70"
                          >
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-mono text-slate-500">
                                  {order.order_no}
                                </span>
                                <span className="text-xs text-slate-400">
                                  {dayjs(order.created_at).format('HH:mm')}
                                </span>
                              </div>
                              <div className="flex items-center gap-2">
                                <span
                                  className={`text-xs font-bold px-2 py-0.5 rounded-full ${badge.color}`}
                                >
                                  {badge.text}
                                </span>
                                {order.status === 'READY' && (
                                  <button
                                    onClick={() => handleMarkServed(order.id)}
                                    className="text-xs font-bold px-2 py-0.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white transition"
                                  >
                                    確認送餐
                                  </button>
                                )}
                              </div>
                            </div>

                            <ul className="space-y-1 text-sm">
                              {order.items.map((item, idx) => (
                                <li
                                  key={item.id ?? idx}
                                  className="flex justify-between text-slate-700"
                                >
                                  <span>
                                    {item.item_name_snapshot} × {item.quantity}
                                  </span>
                                  <span className="font-medium">
                                    NT$ {Number(item.unit_price_snapshot) * item.quantity}
                                  </span>
                                </li>
                              ))}
                            </ul>

                            {order.note && (
                              <p className="text-xs text-amber-700 bg-amber-50 px-2 py-1 rounded">
                                備註：{order.note}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 區塊 A：合併結帳操作區 */}
                {selectedTable.unpaid_total > 0 && (
                  <div className="pt-4 border-t border-slate-200 space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-base font-bold text-slate-700">合併應付總計</span>
                      <span className="text-2xl font-extrabold text-orange-600">
                        NT$ {selectedTable.unpaid_total}
                      </span>
                    </div>

                    {/* 付款方式選擇 */}
                    <div className="grid grid-cols-3 gap-2">
                      {(
                        [
                          { key: 'CASH', label: '現金', icon: Banknote },
                          { key: 'CARD', label: '信用卡', icon: CreditCard },
                          { key: 'LINE_PAY', label: 'LINE Pay', icon: Smartphone },
                        ] as const
                      ).map(({ key, label, icon: Icon }) => (
                        <button
                          key={key}
                          onClick={() => {
                            setPaymentMethod(key);
                            if (key === 'CASH' && !cashInput) {
                              setCashInput(String(selectedTable.unpaid_total));
                            }
                          }}
                          className={`py-2.5 px-3 rounded-xl border text-sm font-bold flex items-center justify-center gap-1.5 transition ${
                            paymentMethod === key
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          <Icon className="w-4 h-4" />
                          {label}
                        </button>
                      ))}
                    </div>

                    {/* 現金實收與找零試算 */}
                    {paymentMethod === 'CASH' && (
                      <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 space-y-3">
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                            實收現金（NT$）
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={cashInput}
                            onChange={(e) => setCashInput(e.target.value)}
                            placeholder={`至少 ${selectedTable.unpaid_total}`}
                            className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-lg font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-400"
                          />
                        </div>

                        {/* 快捷收銀面額 */}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => setCashInput(String(selectedTable.unpaid_total))}
                            className="px-3 py-1 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                          >
                            剛好 ({selectedTable.unpaid_total})
                          </button>
                          {[500, 1000, 2000].map((amount) => (
                            <button
                              key={amount}
                              type="button"
                              onClick={() => setCashInput(String(amount))}
                              className="px-3 py-1 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                            >
                              ${amount}
                            </button>
                          ))}
                        </div>

                        {/* 應找零結果 */}
                        <div className="flex items-center justify-between pt-2 border-t border-slate-200">
                          <span className="text-sm font-semibold text-slate-600">應找零金額</span>
                          {isCashValid ? (
                            <span className="text-xl font-extrabold text-emerald-600">
                              NT$ {changePreview}
                            </span>
                          ) : (
                            <span className="text-sm font-bold text-rose-500">
                              金額不足（差 NT${' '}
                              {Math.max(
                                0,
                                Math.round(
                                  (selectedTable.unpaid_total - (Number.isFinite(parsedCash) ? parsedCash : 0)) *
                                    100
                                ) / 100
                              )}
                              ）
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    <button
                      onClick={handleCheckout}
                      disabled={submitting || !isCashValid}
                      className="w-full py-3.5 rounded-2xl bg-orange-500 hover:bg-orange-600 disabled:bg-slate-300 text-white font-bold text-base shadow-sm transition"
                    >
                      {submitting
                        ? '結帳處理中...'
                        : `確認結帳（合併 ${selectedTable.order_count} 筆訂單）`}
                    </button>
                  </div>
                )}

                {/* 區塊 B：清桌與重置 QR Code Token */}
                {selectedTable.unpaid_total === 0 && selectedTable.status !== 'AVAILABLE' && (
                  <div className="pt-4 border-t border-slate-200 space-y-3">
                    <div className="rounded-2xl bg-sky-50 border border-sky-200 p-3.5 text-xs text-sky-800 flex items-start gap-2">
                      <Sparkles className="w-4 h-4 shrink-0 mt-0.5 text-sky-600" />
                      <span>
                        點擊清桌後，系統將把桌位恢復為「空桌可用」並產生全新的 QR Code
                        驗證碼，前一批客人的舊點餐網址會立即失效。
                      </span>
                    </div>

                    <button
                      onClick={handleClearTable}
                      disabled={submitting}
                      className="w-full py-3.5 rounded-2xl bg-sky-600 hover:bg-sky-700 disabled:bg-slate-300 text-white font-bold text-base flex items-center justify-center gap-2 transition"
                    >
                      <RotateCcw className="w-4 h-4" />
                      {submitting ? '重置中...' : '完成清桌並重置 QR Code Token'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}