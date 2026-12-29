import OrderLines from '../../components/OrderLines';
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import LoadBoundary from '../../components/LoadBoundary';
import SplitBill, { type Split } from './SplitBill';
import { paymentText } from '../../lib/payments';
import { Link } from 'react-router-dom';
import axios from 'axios';
import dayjs from 'dayjs';
import {
  ArrowLeft,
  Banknote,
  CheckCircle2,
  CreditCard,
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
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';
import TableQr from './TableQr';
import TransferForm from './TransferForm';
import FloorQueue, { VisitForm } from './FloorQueue';
import type { CheckoutReceipt, OrderRecord, PosTable, TableStatus } from '../../types';

// 開啟收據與交班畫面才載入的元件。
const FinancePanel = lazy(() => import('./FinancePanel'));

// 各桌況的文字和卡片樣式。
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

// 整單狀態標籤和顏色。
const ORDER_STATUS_TEXT: Record<string, { text: string; color: string }> = {
  PENDING: { text: '待接單', color: 'bg-amber-100 text-amber-800' },
  PREPARING: { text: '製作中', color: 'bg-blue-100 text-blue-800' },
  READY: { text: '可出餐', color: 'bg-emerald-100 text-emerald-800' },
  SERVED: { text: '已上菜', color: 'bg-slate-200 text-slate-700' },
};

// 確認收款時使用的付款方式名稱。
const PAYMENT_METHOD_LABEL: Record<'CASH' | 'CARD' | 'LINE_PAY', string> = {
  CASH: '現金付款',
  CARD: '信用卡',
  LINE_PAY: 'LINE Pay',
};

/**
 * 將桌次資訊和訂單編號組合為帳單識別鍵。
 * @param table 要結帳的桌況快照
 */
function billKey(table: PosTable) {
  return [table.id, table.session_token, table.unpaid_total, ...table.orders.map(/* 以訂單清單辨識加點或取消 */ (o) => o.id)].join(':');
}

/** 集中處理桌況、外場待辦、送餐與收款。 */
export default function PosCashierPage() {
  const { user, api, socket, logout } = useStaff(); // 收銀員身分、授權請求、即時連線及登出操作。
  const [tables, setTables] = useState<PosTable[]>([]); // 所有桌次的未結帳訂單和待辦。
  // 收銀台目前選取的桌子編號。
  const [selectedTableId, setSelectedTableId] = useState<number | null>(null);
  // 顯示即時連線是否正常。
  const [isConnected, setIsConnected] = useState(/* 讀取既有連線狀態 */ () => socket.connected);

  // 付款方式和實收金額綁定目前帳單。
  const [payment, setPayment] = useState<{ key: string; method: CheckoutReceipt['method']; cash: string }>();
  const beginFetch = useLatestRequest(); // 避免舊桌況查詢蓋過付款後的結果。
  const [submitting, setSubmitting] = useState(false); // 同一時間只送出一項外場操作。
  const [finance, setFinance] = useState(false); // 是否切換至收據與交班管理。
  const [splitKey, setSplitKey] = useState(''); // 目前使用分帳表單的帳單識別鍵。
  // 本次結帳收據及所屬用餐憑證。
  const [lastReceipt, setLastReceipt] = useState<(CheckoutReceipt & { session: string }) | null>(null);

  const [toastMsg, setToastMsg] = useState<string | null>(null); // 最近操作的短暫提示。
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // 隱藏上一則提示的計時器。

  /**
   * 替換畫面上的短暫提示並重設倒數。
   * @param msg 給收銀員看的訊息
   */
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(/* 到時移除提示 */ () => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  // 管理短暫提示的生命週期。
  useEffect(() => {
    // 離開頁面時清除計時器。
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  /** 查詢最新桌況，保留仍有效的選桌狀態。 */
  const fetchTables = useCallback(async () => {
    const signal = beginFetch(); // 本次讀取桌況的取消訊號。
    try {
      // 後端回傳的全店桌況。
      const res = await api.get<{ tables: PosTable[] }>('/api/pos/tables', { signal });
      if (signal.aborted) {
        return;
      }
      const nextTables = res.data.tables || []; // 本輪要套用的桌次清單。
      setTables(nextTables);
      // 優先保留上一輪選取的桌次。
      setSelectedTableId((prev) => {
        if (prev !== null && nextTables.some(/* 確認原桌次仍在清單中 */ (t) => t.id === prev)) {
          return prev;
        }
        return nextTables[0]?.id ?? null;
      });
    } catch (err) {
      if (!signal.aborted) {
        console.error('Failed to fetch POS tables:', err);
        showToast('桌況更新失敗，請重新整理再操作');
      }
    }
  }, [api, beginFetch, showToast]);

  // 訂閱外場事件並在首次載入時確認現有連線。
  useEffect(() => {
    /** 連線恢復後加入外場頻道並補讀異動。 */
    const handleConnect = () => {
      setIsConnected(true);
      socket.emit('join_room', 'pos', fetchTables);
    };

    /** 斷線時更新連線指示。 */
    const handleDisconnect = () => {
      setIsConnected(false);
    };

    /** 收到訂單或桌況事件後重新向伺服器核對。 */
    const handleRealtimeRefresh = () => {
      fetchTables();
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('new_order', handleRealtimeRefresh);
    socket.on('order_status_updated', handleRealtimeRefresh);
    socket.on('table_updated', handleRealtimeRefresh);

    socket.on('connect_error', handleRealtimeRefresh);
    if (socket.connected) {
      socket.emit('join_room', 'pos', fetchTables);
    }

    // 解除這個工作台註冊的監聽。
    return () => {
      socket.off('connect', handleConnect);
      socket.off('connect_error', handleRealtimeRefresh);
      socket.off('disconnect', handleDisconnect);
      socket.off('new_order', handleRealtimeRefresh);
      socket.off('order_status_updated', handleRealtimeRefresh);
      socket.off('table_updated', handleRealtimeRefresh);
    };
  }, [fetchTables, socket]);

  // 依選取編號取得的最新桌況。
  const selectedTable = useMemo(
    // 只在清單或選桌變動時查找。
    () => tables.find(/* 比對桌次編號 */ (t) => t.id === selectedTableId) || null,
    [tables, selectedTableId]
  );

  // 空桌、用餐、待清桌和待送餐統計。
  const summary = useMemo(/* 彙整全場即時指標 */ () => {
    return {
      available: tables.filter(/* 計算可開桌數 */ (t) => t.status === 'AVAILABLE').length,
      occupied: tables.filter(/* 計算用餐中桌數 */ (t) => t.status === 'OCCUPIED').length,
      cleaning: tables.filter(/* 計算待清桌數 */ (t) => t.status === 'NEEDS_CLEANING').length,
      readyCount: tables.reduce(/* 累加已備妥訂單數 */ (sum, t) => sum + t.ready_order_count, 0),
    };
  }, [tables]);

  // 桌次或訂單清單變動時，不沿用舊帳單的付款方式及實收金額。
  const key = selectedTable ? billKey(selectedTable) : ''; // 這次結帳所依據的帳單版本。
  const unpaidTotal = selectedTable?.unpaid_total ?? 0; // 目前桌次尚未收取的金額，單位為元。
  // 必須有訂單且全部送達才能收款。
  const canCheckout = selectedTable && selectedTable.order_count > 0 &&
    selectedTable.orders.every(/* 逐單確認已完成送餐 */ (order) => order.status === 'SERVED');
  const paymentMethod = payment?.key === key ? payment.method : 'CASH'; // 帳單異動時回到現金模式。
  // 只沿用同一帳單已輸入的現金金額。
  const cashInput = payment?.key === key ? payment.cash : unpaidTotal === 0 ? '0' : '';
  /**
   * 將實收金額綁定至本次現金帳單。
   * @param cash 收銀員輸入的原始金額文字
   */
  const setCashInput = (cash: string) => setPayment({ key, method: 'CASH', cash });
  const parsedCash = Number(cashInput); // 轉為數字的現金實收額。
  // 限制金額範圍且小數最多兩位。
  const validAmount = cashInput.trim() !== '' && Number.isFinite(parsedCash) && parsedCash >= 0 &&
    parsedCash <= 99_999_999.99 && Math.round(parsedCash * 100) / 100 === parsedCash;
  // 現金必須足額，其他方式依應收結算。
  const isCashValid = paymentMethod !== 'CASH' || (validAmount && parsedCash >= unpaidTotal);
  // 以整數分相減後換回元的預估找零。
  const changePreview = paymentMethod === 'CASH' && isCashValid
    ? (Math.round(parsedCash * 100) - Math.round(unpaidTotal * 100)) / 100 : 0;

  /**
   * 切換桌次並以應收金額重設付款狀態。
   * @param table 選取的桌次和帳單資料
   */
  const handleSelectTable = (table: PosTable) => {
    setSelectedTableId(table.id);
    setPayment({ key: billKey(table), method: 'CASH', cash: String(table.unpaid_total) });
    setLastReceipt(null);
  };

  /**
   * 統一送出外場操作並在結果不明時重查桌況。
   * @param url 要呼叫的 API 路徑
   * @param data 帶入桌次或品項狀態的請求內容
   * @param post 為真時使用 POST，預設使用 PATCH
   */
  async function updateFloor(url: string, data: object, post = false) {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    try {
      // 外場異動經後端確認的結果。
      const result = await api.request({ method: post ? 'POST' : 'PATCH', url, data, timeout: 10000 });
      showToast(result.data.message);
    } catch (error) {
      showToast(axios.isAxiosError(error) && error.response?.data?.message || '尚未收到確認，請核對最新進度');
    } finally {
      await fetchTables();
      setSubmitting(false);
    }
  }

  /**
   * 確認整單送達或取消，取消前顯示庫存回補範圍。
   * @param order 畫面上的訂單與各行進度
   * @param status 目標為已送餐或已取消
   */
  const handleOrderAction = async (order: OrderRecord, status: 'SERVED' | 'CANCELLED') => {
    if (submitting) {
      return;
    }
    // 尚未動工且取消時可能回補庫存的明細。
    const pending = order.items.filter(/* 篩選尚未製作的行 */ item => item.status === 'PENDING');
    if (status === 'CANCELLED') {
      // 未開工的總份數。
      const count = pending.reduce(/* 加總未開工份數 */ (sum, item) => sum + item.quantity, 0);
      // 依製作進度說明取消對庫存的影響。
      const warning = count
        ? `尚有 ${count} 份未開工，僅回補其中的限量品項。已開工品項不回補。`
        : '餐點已開始製作，不會回補庫存。';
      if (!window.confirm(`確定取消 ${order.order_no} 整筆訂單？${warning}`)) {
        return;
      }
    }
    setSubmitting(true);
    try {
      await api.patch(`/api/orders/${order.id}/status`, {
        status, expectedStatus: order.status,
        expectedPendingIds: status === 'CANCELLED' ? pending.map(/* 讓後端核對待製作清單有無改變 */ item => item.id) : undefined,
      });
      showToast(status === 'SERVED' ? '已標記為上菜完成' : '已取消訂單');
    } catch (err) {
      showToast(axios.isAxiosError(err) && err.response?.data?.message || '請核對最新訂單狀態');
    } finally {
      await fetchTables();
      setSubmitting(false);
    }
  };

  /**
   * 帶入帳單快照結清整桌，收到確認後更新收據及桌況。
   * @param split 折抵和分帳明細，單一付款時省略
   */
  const handleCheckout = async (split?: Split) => {
    if (!selectedTable || !canCheckout || (!split && !isCashValid) || submitting) {
      return;
    }
    // 付款前再次核對桌號、訂單筆數與折抵後應付額。
    const summary = `${selectedTable.table_code} 桌，共 ${selectedTable.order_count} 筆，應付 NT$ ${split?.amountPaid ?? unpaidTotal}`;
    if (!window.confirm(`${summary}，確認以${split ? '分帳方式' : PAYMENT_METHOD_LABEL[paymentMethod]}結帳？`)) {
      return;
    }
    setSubmitting(true);
    try {
      // 整桌交易完成後取得的正式收據。
      const res = await api.post<{ message: string; receipt: CheckoutReceipt }>(
        `/api/pos/tables/${selectedTable.id}/checkout`,
        {
          sessionToken: selectedTable.session_token,
          orderIds: selectedTable.orders.map(/* 傳送畫面所見的整個帳單範圍 */ (order) => order.id),
          expectedTotal: unpaidTotal,
          method: paymentMethod,
          amountPaid: paymentMethod === 'CASH' ? parsedCash : unpaidTotal,
          ...split,
        }
      );
      // 收到結清確認就同步更新桌況與收據，避免等候重讀期間仍顯示舊帳或舊 QR Code。
      setTables(current => current.map(/* 只清空同一用餐憑證的桌次 */ table => {
        if (table.id !== selectedTable.id || table.session_token !== selectedTable.session_token) {
          return table;
        }
        return {
          ...table, status: 'NEEDS_CLEANING', orders: [], requests: [], unpaid_total: 0, order_count: 0, ready_order_count: 0,
        };
      }));
      setLastReceipt({ ...res.data.receipt, session: selectedTable.session_token });
      showToast(res.data.message);
    } catch (err) {
      showToast(axios.isAxiosError(err) && err.response?.data?.message || '未收到結帳確認，請先核對帳單');
    } finally {
      setPayment(undefined);
      await fetchTables();
      setSubmitting(false);
    }
  };

  /** 以目前桌次的憑證確認清桌並更新桌況。 */
  const handleClearTable = async () => {
    if (!selectedTable || submitting) {
      return;
    }
    setSubmitting(true);
    try {
      // 清桌成功的確認訊息。
      const res = await api.post<{ message: string }>(
        `/api/pos/tables/${selectedTable.id}/clear`, { sessionToken: selectedTable.session_token }
      );
      setLastReceipt(null);
      showToast(res.data.message);
    } catch (err) {
      showToast(axios.isAxiosError(err) && err.response?.data?.message || '請確認最新桌況');
    } finally {
      await fetchTables();
      setSubmitting(false);
    }
  };

  if (finance) {
    return <LoadBoundary label="交班與收據" className="p-8"><FinancePanel back={/* 回到桌況 */ () => setFinance(false)} /></LoadBoundary>;
  }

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
              收銀員 {user.displayName}（{user.username}）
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
          <button disabled={submitting} className="rounded-xl bg-slate-900 px-3 py-2 text-white"
            onClick={/* 開啟個人帳務 */ () => setFinance(true)}>交班與收據</button>
          <button onClick={logout} className="rounded-xl px-3 py-2 bg-rose-50 text-rose-700 hover:bg-rose-100">
            登出
          </button>
        </div>
      </header>

      {/* 主內容：左側桌位圖 + 右側結帳與操作面板 */}
      <main className="flex-1 p-3 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-5 max-w-7xl w-full mx-auto">
        {/* 左側：視覺化桌位圖 */}
        <section className="min-w-0 lg:col-span-7 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-slate-800">店內桌位平面圖</h2>
            <span className="text-xs text-slate-500">點擊桌位即可查看明細、結帳或清桌</span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-2 gap-4">
            {tables.map(/* 依各桌狀態顯示桌卡 */ (table) => {
              const style = TABLE_STATUS_STYLE[table.status]; // 本桌狀態對應的樣式。
              const isSelected = table.id === selectedTable?.id; // 目前正在操作的桌次標記。

              return (
                <button
                  key={table.id}
                  disabled={submitting}
                  onClick={/* 切換收銀目標 */ () => handleSelectTable(table)}
                  className={`text-left rounded-3xl border-2 p-3 sm:p-5 transition relative shadow-xs ${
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

                  <div className="flex flex-wrap items-start justify-between mb-3 gap-1">
                    <div>
                      <span className="text-3xl font-extrabold text-slate-900">
                        {table.table_code}
                      </span>
                      <div className="flex items-center gap-1 text-xs text-slate-500 mt-1">
                        <Users className="w-3.5 h-3.5" />
                        <span>{table.guest_count ? table.guest_count + ' / ' : ''}{table.capacity} 人座</span>
                      </div>
                    </div>
                    <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${style.badge}`}>
                      {style.label}
                    </span>
                  </div>

                  {table.requests.length > 0 && <p className="mb-2 text-xs font-bold text-rose-700">服務需求 {table.requests.length} 件</p>}
                  <div className="pt-3 border-t border-slate-200/80 flex flex-wrap items-end justify-between">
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
          <FloorQueue tables={tables} busy={submitting} update={updateFloor} select={/* 由待辦切換至該桌 */ table => {
            handleSelectTable(table);
            document.getElementById('table-detail')?.scrollIntoView({ block: 'nearest' });
          }} />
        </section>

        <section id="table-detail" className="min-w-0 lg:col-span-5">
          {!selectedTable ? (
            <div className="bg-white rounded-3xl border border-slate-200 p-10 text-center text-slate-400">
              請從左側選擇任一桌位
            </div>
          ) : (
            <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden flex flex-col">
              {/* 面板標頭 */}
              <div className="p-5 bg-slate-900 text-white flex flex-wrap gap-3 items-center justify-between">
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
                </div>
                {selectedTable.status !== 'NEEDS_CLEANING' && (
                  <TableQr key={selectedTable.session_token} table={selectedTable} />
                )}
              </div>

              <div className="p-5 space-y-5">
                {selectedTable.status !== 'NEEDS_CLEANING' && (
                  <VisitForm key={[selectedTable.session_token, selectedTable.status, selectedTable.guest_count].join('-')}
                    table={selectedTable} update={updateFloor} busy={submitting} />
                )}
                {selectedTable.status === 'OCCUPIED' && <TransferForm key={selectedTable.session_token} table={selectedTable}
                  tables={tables} busy={submitting} update={updateFloor} />}
                {lastReceipt && lastReceipt.session === selectedTable.session_token && lastReceipt.tableCode === selectedTable.table_code && (
                  <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 space-y-2">
                    <div className="flex items-center gap-2 text-emerald-800 font-bold">
                      <CheckCircle2 className="w-5 h-5" />
                      <span>結帳完成收據（合併 {lastReceipt.orderCount} 筆訂單）</span>
                    </div>
                    <div className="border-y border-emerald-200 py-3">
                      <OrderLines items={lastReceipt.items} />
                    </div>
                    <div className="text-sm text-emerald-900 space-y-1">
                      <div className="flex justify-between">
                        <span>收銀員</span>
                        <span className="font-semibold">{lastReceipt.cashier.displayName}（{lastReceipt.cashier.username}）</span>
                      </div>
                      <div className="flex justify-between">
                        <span>付款方式</span>
                        <span className="font-semibold">
                          {paymentText(lastReceipt)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span>應付總額{lastReceipt.discount > 0 && `（折抵 ${lastReceipt.discount}）`}</span>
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
                    {selectedTable.order_count > 0 && (
                      <span className="text-xs text-slate-500">結帳時將自動合併計算</span>
                    )}
                  </div>

                  {selectedTable.orders.length === 0 ? (
                    <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-6 text-center text-sm text-slate-400">
                      {selectedTable.status === 'NEEDS_CLEANING'
                        ? '本桌帳單皆已結清，請點擊下方按鈕完成清桌並重置 QR Code。'
                        : selectedTable.status === 'OCCUPIED'
                            ? '本桌目前沒有未結訂單，可繼續點餐或結束用餐。'
                            : '此桌目前沒有進行中的訂單。'}
                    </div>
                  ) : (
                    <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                      {selectedTable.orders.map(/* 顯示訂單進度與操作 */ (order) => {
                        // 訂單狀態標籤，未知狀態以原值呈現。
                        const badge = ORDER_STATUS_TEXT[order.status] || {
                          text: order.status,
                          color: 'bg-slate-100 text-slate-700',
                        };
                        return (
                          <div
                            key={order.id}
                            className="rounded-2xl border border-slate-200 p-3.5 space-y-2 bg-slate-50/70"
                          >
                            {order.guest_label && <p className="break-all text-sm font-bold">點餐人 · {order.guest_label}</p>}
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <span className="break-all text-xs font-mono text-slate-500">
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
                                {(order.status === 'PENDING' || order.status === 'PREPARING') && !order.items.some(/* 已有品項送達就不能整單取消 */ item => item.status === 'SERVED') && (
                                  <button
                                    disabled={submitting}
                                    onClick={/* 取消尚未送達的整筆訂單 */ () => handleOrderAction(order, 'CANCELLED')}
                                    className="text-xs font-bold px-2 py-1 rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100"
                                  >
                                    取消整單
                                  </button>
                                )}
                                {order.status === 'READY' && (
                                  <button
                                    disabled={submitting}
                                    onClick={/* 確認整張訂單送達 */ () => handleOrderAction(order, 'SERVED')}
                                    className="text-xs font-bold px-2 py-0.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white transition"
                                  >
                                    確認送餐
                                  </button>
                                )}
                              </div>
                            </div>

                            <OrderLines items={order.items} />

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
                {selectedTable.order_count > 0 && (
                  <div className="pt-4 border-t border-slate-200 space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-base font-bold text-slate-700">合併應付總計</span>
                      <span className="text-2xl font-extrabold text-orange-600">
                        NT$ {selectedTable.unpaid_total}
                      </span>
                    </div>

                    <button disabled={!canCheckout || submitting} className="text-sm font-bold text-orange-800 disabled:hidden"
                      onClick={/* 切換這張帳單的分帳模式 */ () => setSplitKey(splitKey === key ? '' : key)}>{splitKey === key ? '返回一般收款' : '折抵與分帳'}</button>
                    {splitKey === key ? <SplitBill key={key} total={unpaidTotal} busy={submitting || !canCheckout} pay={handleCheckout} /> : <>
                    <div className="grid grid-cols-3 gap-2">
                      {(
                        [
                          { key: 'CASH', label: '現金', icon: Banknote },
                          { key: 'CARD', label: '信用卡', icon: CreditCard },
                          { key: 'LINE_PAY', label: 'LINE Pay', icon: Smartphone },
                        ] as const
                      ).map(/* 建立各種付款方式的按鈕 */ ({ key: method, label, icon: Icon }) => (
                        <button
                          key={method}
                          onClick={/* 為本帳單選擇收款方式 */ () => setPayment({ key, method, cash: cashInput || String(unpaidTotal) })}
                          className={`py-2.5 px-3 rounded-xl border text-sm font-bold flex items-center justify-center gap-1.5 transition ${
                            paymentMethod === method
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
                            step="0.01"
                            value={cashInput}
                            onChange={/* 保存現金輸入文字 */ (e) => setCashInput(e.target.value)}
                            placeholder={`至少 ${selectedTable.unpaid_total}`}
                            className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-lg font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-400"
                          />
                        </div>

                        {/* 快捷收銀面額 */}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={/* 帶入剛好足額的現金 */ () => setCashInput(String(selectedTable.unpaid_total))}
                            className="px-3 py-1 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                          >
                            剛好 ({selectedTable.unpaid_total})
                          </button>
                          {[500, 1000, 2000].map(/* 建立常用面額按鈕 */ (amount) => (
                            <button
                              key={amount}
                              type="button"
                              onClick={/* 快速填入所選面額 */ () => setCashInput(String(amount))}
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
                              {validAmount
                                ? `金額不足（差 NT$ ${Math.round((unpaidTotal - parsedCash) * 100) / 100}）`
                                : '請輸入有效金額，最多兩位小數'}
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    <button
                      onClick={/* 以單一方式結帳 */ () => handleCheckout()}
                      disabled={submitting || !canCheckout || !isCashValid}
                      className="w-full py-3.5 rounded-2xl bg-orange-500 hover:bg-orange-600 disabled:bg-slate-300 text-white font-bold text-base shadow-sm transition"
                    >
                      {!canCheckout
                        ? '所有餐點上菜後即可結帳'
                        : submitting
                          ? '處理中...'
                          : `確認結帳（合併 ${selectedTable.order_count} 筆訂單）`}
                    </button>
                    </>}
                  </div>
                )}

                {/* 區塊 B：清桌與重置 QR Code Token */}
                {selectedTable.order_count === 0 && selectedTable.status !== 'AVAILABLE' && (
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
                      {submitting ? '重置中...' : '完成清桌並更新點餐碼'}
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
