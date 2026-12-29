import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import axios from 'axios';
import dayjs from 'dayjs';
import {
  ShoppingBag,
  ClipboardList,
  UtensilsCrossed,
  X,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { createSocket } from '../../lib/socket';
import { useLatestRequest } from '../../lib/useLatestRequest';
import type { CartItem, MenuData, OrderRecord, ServiceRequest, TableStatus } from '../../types';
import ServiceBell from './ServiceBell';
import OrderLines from '../../components/OrderLines';
import DishList from './DishList';
import DishDialog from './DishDialog';
import CartLines from './CartLines';
import { cents, itemGroups, needsReview, putLine, unitCents } from './cart';

// 整張訂單的狀態標籤與配色。
const ORDER_STATUS_LABEL: Record<string, { text: string; color: string }> = {
  PENDING: { text: '等待接單', color: 'bg-amber-100 text-amber-800' },
  PREPARING: { text: '廚房製作中', color: 'bg-blue-100 text-blue-800' },
  READY: { text: '製作完成待出餐', color: 'bg-emerald-100 text-emerald-800' },
  SERVED: { text: '已上菜', color: 'bg-slate-100 text-slate-700' },
  CANCELLED: { text: '已取消', color: 'bg-rose-100 text-rose-800' },
  PAID: { text: '已結帳', color: 'bg-purple-100 text-purple-800' },
};

interface Attempt {
  guestLabel?: string;
  requestId: string;
  cart: CartItem[];
  note: string;
}

/** 為每次新訂單建立識別碼，連線中斷後重試時沿用。 */
function newRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), /* 每個隨機位元組補成兩位十六進位數 */ (n) => n.toString(16).padStart(2, '0')).join('');
}

/**
 * 從瀏覽器分頁還原尚未收到結果的送單內容。
 * @param key 區分桌號和本次用餐的儲存鍵
 */
function loadAttempt(key: string): Attempt | null {
  try {
    // 上次送單的快照，使用前需確認欄位可用。
    const attempt: Attempt | null = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (attempt) {
      // 同一桌次升級前送出的普通餐點仍可沿用原識別碼重試。
      attempt.cart = attempt.cart.map(/* 還原各行先前選擇的規格 */ line => ({ ...line, choices: line.choices ?? [], note: line.note ?? '' }));
    }
    return attempt;
  } catch {
    return null;
  }
}

/**
 * 保存或清除待確認的訂單，讓重新整理後仍能安全重試。
 * @param key 當次用餐的儲存鍵
 * @param attempt 原始送單快照，傳入 null 表示清除
 */
function saveAttempt(key: string, attempt: Attempt | null) {
  try {
    if (attempt) {
      sessionStorage.setItem(key, JSON.stringify(attempt));
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // 瀏覽器限制儲存時，仍保留本頁的重試資料。
  }
}

/** 解析掃碼網址，桌號或憑證改變時重建點餐狀態。 */
export default function CustomerOrderPage() {
  const { tableCode = '' } = useParams(); // 掃碼網址路徑中的桌號。
  const { hash, search } = useLocation(); // 新舊兩種連結攜帶憑證的位置。
  // 優先從網址片段讀取桌次憑證，清桌前仍接受舊版 ?token= 連結。
  const token = new URLSearchParams(hash.slice(1)).get('token') ?? new URLSearchParams(search).get('token') ?? '';

  return <TableOrder key={`${tableCode}:${token}`} tableCode={tableCode} token={token} />;
}

/** 用 tableCode 辨識桌號、token 驗證本次用餐，同步菜單、購物車和同桌訂單。 */
function TableOrder({ tableCode, token }: { tableCode: string; token: string }) {
  // 以本次用餐憑證接收桌況、出餐進度與菜單更新的連線。
  const socket = useMemo(/* 桌號或憑證改變時重建連線 */ () => createSocket({ tableCode, sessionToken: token }), [tableCode, token]);
  const storageKey = `pending-order:${tableCode}:${token}`; // 隔離不同桌次的分頁暫存鍵。
  // 尚未確認是否已成立的訂單。
  const [pending, setPending] = useState(/* 首次渲染才讀取待確認訂單 */ () => loadAttempt(storageKey));
  // 最新可點的餐點、分類與規格。
  const [menu, setMenu] = useState<MenuData>({ categories: [], items: [], groups: [] });
  // 目前開啟的餐點和編輯前的購物車明細。
  const [detail, setDetail] = useState<{ id: number; line?: CartItem } | null>(null);
  const [orders, setOrders] = useState<OrderRecord[]>([]); // 這次用餐的全桌訂單。
  // 用餐人數與目前桌況。
  const [visit, setVisit] = useState<{ status: TableStatus; guestCount: number | null }>();
  const [requests, setRequests] = useState<ServiceRequest[]>([]); // 本桌呼叫服務員的紀錄。
  // 尚未送出的品項，重試時沿用原始快照。
  const [cart, setCart] = useState<CartItem[]>(pending?.cart ?? []);
  const [note, setNote] = useState(pending?.note ?? ''); // 隨整張訂單送出的備註。
  const [guestLabel, setGuestLabel] = useState(pending?.guestLabel ?? ''); // 讓同桌顧客辨識餐點的稱呼。
  const [mineOnly, setMineOnly] = useState(false); // 是否只看這個分頁送出的訂單。
  // 本分頁已確認成立的訂單編號。
  const [mine, setMine] = useState<number[]>(/* 只在進入本桌時讀取分頁紀錄 */ () => {
    try {
      // 上次儲存的個人訂單清單。
      const ids = JSON.parse(sessionStorage.getItem('mine:' + storageKey) ?? '[]');
      return Array.isArray(ids) ? ids.filter(Number.isSafeInteger) : [];
    } catch {
      return [];
    }
  });

  // 菜單與已點紀錄之間的切換狀態。
  const [activeTab, setActiveTab] = useState<'MENU' | 'ORDERS'>('MENU');
  const [isCartOpen, setIsCartOpen] = useState(!!pending); // 購物車抽屜是否展開。

  const [loading, setLoading] = useState(true); // 首次載入桌況時顯示等待畫面。
  const [submitting, setSubmitting] = useState(false); // 送單期間停用操作並顯示進度。
  const [errorMsg, setErrorMsg] = useState<string | null>(null); // 阻止繼續點餐的錯誤提示。
  const [toastMsg, setToastMsg] = useState<string | null>(null); // 不阻斷操作的短暫通知。
  // 取消上一則提示用的計時器。
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * 以新提示取代尚未消失的舊提示。
   * @param msg 給顧客看的訊息
   */
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(/* 逾時後收起提示 */ () => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 3000);
  }, []);

  // 管理提示計時器的生命週期。
  useEffect(() => {
    // 卸載時停止倒數。
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const beginSessionRequest = useLatestRequest(); // 新桌況請求開始時中止舊請求。
  const beginMenuRequest = useLatestRequest(); // 菜單查詢獨立取消，避免干擾桌況更新。
  const sessionLoaded = useRef(false); // 首次同步失敗需擋住操作，後續失敗則保留畫面。
  const sending = useRef(false); // 同步攔截連點，避免 React 更新畫面前重送。
  const [closed, setClosed] = useState(false); // 已經結帳的桌次只能查閱訂單。

  /** 更新菜單並關閉已下架的餐點視窗。 */
  const refreshMenu = useCallback(async () => {
    const signal = beginMenuRequest(); // 本輪菜單讀取的取消訊號。
    try {
      const { data } = await axios.get<MenuData>('/api/menu', { signal }); // 伺服器最新的菜單資料。
      if (!signal.aborted) {
        setMenu(data);
        // 保留仍存在的餐點視窗。
        setDetail(current => current && data.items.some(/* 核對目前開啟的品項 */ item => item.id === current.id) ? current : null);
      }
    } catch {
      if (!signal.aborted) {
        showToast('菜單暫時無法更新，請重新整理');
      }
    }
  }, [showToast, beginMenuRequest]);

  /** 重新驗證本桌並讀取用餐資料，結帳後收起購物車。 */
  const refreshSession = useCallback(async () => {
    const signal = beginSessionRequest(); // 這次桌況同步的取消訊號。
    try {
      // 驗證憑證後取得的桌次、訂單與服務紀錄。
      const { data } = await axios.get<{ table: typeof visit; orders: OrderRecord[]; requests: ServiceRequest[] }>(
        `/api/tables/${encodeURIComponent(tableCode)}/session`, { headers: { 'X-Table-Session': token }, signal }
      );
      if (signal.aborted || !data.table) {
        return;
      }
      sessionLoaded.current = true;
      setVisit(data.table);
      setRequests(data.requests);
      setOrders(data.orders);
      const paid = data.table.status === 'NEEDS_CLEANING'; // 待清桌表示本次已經結帳。
      setClosed(paid);
      if (paid) {
        setActiveTab('ORDERS');
        setIsCartOpen(false);
        saveAttempt(storageKey, null);
      }
      setErrorMsg(null);
    } catch (err) {
      if (signal.aborted) {
        return;
      }
      if (axios.isAxiosError(err) && err.response?.status === 403) {
        setErrorMsg(err.response.data.message);
        saveAttempt(storageKey, null);
      } else if (!sessionLoaded.current) {
        setErrorMsg('無法同步桌況，請檢查網路後再試。');
      } else {
        showToast('桌況暫時無法同步，請檢查網路後再試');
      }
    } finally {
      if (!signal.aborted) {
        setLoading(false);
      }
    }
  }, [tableCode, token, storageKey, beginSessionRequest, showToast]);

  // 訂閱本桌事件並在重連時補讀狀態。
  useEffect(() => {
    /** 同時重讀菜單和本桌狀態，補回離線時的變更。 */
    const sync = () => {
      void refreshSession();
      void refreshMenu();
    };
    /** 連線或重連後重新加入桌號頻道，收到確認才同步。 */
    const handleConnect = () => {
      socket.emit('join_table', { tableCode, sessionToken: token }, sync);
    };
    /** 依 status 提示整單狀態，progressOnly 表示只有品項進度變化。 */
    const handleStatusUpdated = ({ status, progressOnly }: { status: OrderRecord['status']; progressOnly?: boolean }) => {
      if (status === 'PREPARING' && !progressOnly) {
        showToast('廚房已接單，開始製作您的餐點！');
      } else if (status === 'READY' && !progressOnly) {
        showToast('您的餐點已製作完成，即將為您送上！');
      } else if (status === 'CANCELLED') {
        showToast('本桌有訂單已取消，請查看已點紀錄');
      } else if (status === 'PAID') {
        setClosed(true);
        setIsCartOpen(false);
        setActiveTab('ORDERS');
      }
      void refreshSession();
    };
    /**
     * 桌次失效時中止請求、捨棄舊單並離開即時頻道。
     * @param payload 伺服器提供的失效原因
     */
    const handleReset = (payload: { message: string }) => {
      beginSessionRequest();
      setLoading(false);
      saveAttempt(storageKey, null);
      setErrorMsg(payload.message);
      socket.disconnect();
    };

    sync();
    socket.on('connect', handleConnect);
    socket.on('connect_error', refreshSession);
    socket.on('menu_updated', refreshMenu);
    socket.on('order_created', refreshSession);
    socket.on('table_updated', refreshSession);
    socket.on('order_status_updated', handleStatusUpdated);
    socket.on('session_reset', handleReset);
    if (socket.connected) {
      handleConnect();
    } else {
      socket.connect();
    }
    // 解除原有監聽並斷線。
    return () => {
      socket.off('connect', handleConnect);
      socket.off('connect_error', refreshSession);
      socket.off('menu_updated', refreshMenu);
      socket.off('order_created', refreshSession);
      socket.off('table_updated', refreshSession);
      socket.off('order_status_updated', handleStatusUpdated);
      socket.off('session_reset', handleReset);
      socket.disconnect();
    };
  }, [socket, tableCode, token, refreshMenu, refreshSession, showToast, storageKey, beginSessionRequest]);

  const quantities = new Map<number, number>(); // 同一餐點跨規格合計的份數。
  // 累計各行共用的庫存需求。
  for (const line of cart) {
    const id = line.menuItem.id; // 用來合併不同規格的餐點編號。
    quantities.set(id, (quantities.get(id) ?? 0) + line.quantity);
  }
  // 用餐點編號快速查找即時價格與庫存。
  const currentItems = new Map(menu.items.map(/* 建立編號和餐點的對照 */ item => [item.id, item]));
  // 第一項無法依原份數供應的餐點。
  const unavailable = cart.find(/* 檢查下架、臨時售罄和剩餘份數 */ ({ menuItem }) => {
    const current = currentItems.get(menuItem.id); // 購物車餐點在最新菜單中的資料。
    return !current || current.kitchen_sold_out || (current.stock !== null && current.stock < quantities.get(menuItem.id)!);
  });
  // 需要顧客重新確認價格或規格的明細。
  const changed = new Set(cart.filter(/* 找出價格或選項有變動的明細 */ line => {
    const item = currentItems.get(line.menuItem.id); // 用來和原快照比較的新版本。
    return item && needsReview(line, item, menu.groups);
  }));
  const locked = submitting || !!pending || closed; // 送單中、結果未明或已結帳都不能再編輯。
  const selected = detail && currentItems.get(detail.id); // 詳細視窗對應的最新餐點。
  // 編輯時先加回原份數，null 表示不限制數量。
  const remaining = selected?.kitchen_sold_out ? 0 : selected && selected.stock !== null
    ? Math.max(0, selected.stock - (quantities.get(selected.id) ?? 0) + (detail?.line?.quantity ?? 0))
    : null;
  // 購物車全部餐點的份數。
  const totalCount = cart.reduce(/* 加上該行的份數 */ (sum, line) => sum + line.quantity, 0);
  // 先用分加總再換算成元的購物車金額。
  const totalPrice = cart.reduce(/* 累加含規格的單價乘以份數 */ (sum, line) => sum + unitCents(line) * line.quantity, 0) / 100;
  // 全桌未結清的有效訂單總額，單位為元。
  const balance = orders.filter(/* 排除已結清與取消的訂單 */ o => o.status !== 'PAID' && o.status !== 'CANCELLED')
    .reduce(/* 以分累計整桌應付金額 */ (sum, order) => sum + cents(order.total_amount), 0) / 100;
  const invalid = !!unavailable || changed.size > 0; // 新訂單送出前需排除停售、缺貨與規格異動。

  /**
   * 依品項、規格和備註合併新明細，編輯時替換原行。
   * @param line 確認後的品項與份數
   */
  function saveLine(line: CartItem) {
    if (locked) {
      return;
    }
    // 以最新購物車合併編輯結果。
    setCart(prev => putLine(prev, line, detail?.line));
    setDetail(null);
  }

  /**
   * 更新單行份數，移除最後一行時關閉購物車。
   * @param line 要變動的原始購物車明細
   * @param quantity 新的份數，小於等於零就移除
   */
  function changeQuantity(line: CartItem, quantity: number) {
    if (locked) {
      return;
    }
    if (quantity <= 0) {
      setCart(cart.filter(/* 移除指定行 */ c => c !== line));
      if (cart.length === 1) {
        setIsCartOpen(false);
      }
    } else {
      setCart(cart.map(/* 只改目標行的份數 */ c => c === line ? { ...c, quantity } : c));
    }
  }

  /** 鎖定送單快照，回應不確定時保留相同識別碼以免重複下單。 */
  const handleSubmitOrder = async () => {
    if (!cart.length || sending.current || closed || (!pending && invalid)) {
      return;
    }
    sending.current = true;
    setSubmitting(true);
    // 有待確認訂單就原樣重送，避免相同識別碼搭配不同內容。
    const attempt = pending ?? { requestId: newRequestId(), cart, note, guestLabel };
    saveAttempt(storageKey, attempt);
    try {
      // 後端確認成立或已經存在的訂單。
      const { data } = await axios.post<{ message: string; order: OrderRecord }>('/api/orders', {
        tableCode,
        sessionToken: token,
        requestId: attempt.requestId,
        guestLabel: attempt.guestLabel,
        note: attempt.note,
        items: attempt.cart.map(/* 送出餐點編號、選項和預期單價 */ (c) => ({
          menuItemId: c.menuItem.id,
          quantity: c.quantity,
          expectedUnitPrice: unitCents(c) / 100,
          choiceIds: c.choices.map(/* 傳送選項編號供後端重新計價 */ choice => choice.id),
          note: c.note,
        })),
      }, { timeout: 15000 });

      saveAttempt(storageKey, null);
      setPending(null);
      // 避免通知和送單回應各加入一次。
      setOrders((prev) => prev.some(/* 檢查訂單編號是否已存在 */ (o) => o.id === data.order.id) ? prev : [data.order, ...prev]);
      // 本次與先前的個人訂單編號，去除重試造成的重複。
      const nextMine = [...new Set([...mine, data.order.id])];
      setMine(nextMine);
      try {
        sessionStorage.setItem('mine:' + storageKey, JSON.stringify(nextMine));
      } catch {
        // 限制儲存的瀏覽器仍可在目前頁面篩選。
      }
      setCart([]);
      setNote('');
      setIsCartOpen(false);
      setActiveTab('ORDERS');
      showToast(data.message);
    } catch (err) {
      // 區分伺服器明確拒絕和未收到回應。
      const response = axios.isAxiosError(err) ? err.response : undefined;
      if (response && [400, 403, 404, 409, 413].includes(response.status)) {
        saveAttempt(storageKey, null);
        setPending(null);
        showToast(response.data.message || '請重新確認購物車');
      } else {
        setPending(attempt);
        showToast('還沒收到送單結果，請重試這筆訂單');
      }
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
    // 重新讀取失敗不會改變已確認的送單結果。
    void refreshSession();
    void refreshMenu();
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-600">
        載入菜單中...
      </div>
    );
  }

  if (errorMsg) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="max-w-sm w-full bg-white rounded-2xl shadow p-6 text-center space-y-3">
          <AlertCircle className="w-12 h-12 text-rose-500 mx-auto" />
          <h1 className="text-lg font-bold text-slate-800">無法進入點餐</h1>
          <p className="text-sm text-slate-500">{errorMsg}</p>
          <button onClick={/* 重新載入本桌點餐頁 */ () => window.location.reload()} className="mt-3 text-sm font-bold text-orange-700">
            重新載入
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 pb-28 max-w-md mx-auto shadow-sm border-x border-slate-200 relative">
      {/* Toast 提示 */}
      {toastMsg && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 bg-slate-900 text-white text-sm px-4 py-2.5 rounded-full shadow-lg flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* 頂部桌號標頭 */}
      <header className="sticky top-0 z-20 bg-white border-b border-slate-200 px-4 pt-4 pb-3">
        <div className="flex items-center justify-between mb-3">
          <div className="min-w-0">
            <h1 className="text-base font-bold text-slate-900">饗味小館</h1>
            <p className="text-xs text-slate-500">{visit?.guestCount ? visit.guestCount + ' 人用餐' : '掃碼點餐'}</p>
          </div>
          {!closed && visit?.status === 'OCCUPIED' && <ServiceBell tableCode={tableCode} token={token}
            requests={requests} refresh={refreshSession} newId={newRequestId} />}
          <span className="px-3 py-1 rounded-full bg-orange-100 text-orange-700 font-bold text-sm">
            桌號 {tableCode}
          </span>
        </div>

        {/* 菜單 / 已點訂單 頁籤切換 */}
        <div className="grid grid-cols-2 gap-2 bg-slate-100 p-1 rounded-xl">
          <button
            onClick={/* 回到菜單 */ () => setActiveTab('MENU')}
            className={`py-2 text-sm font-medium rounded-lg flex items-center justify-center gap-1.5 transition ${activeTab === 'MENU'
                ? 'bg-white text-orange-600 shadow-sm'
                : 'text-slate-600'
              }`}
          >
            <UtensilsCrossed className="w-4 h-4" />
            瀏覽菜單
          </button>
          <button
            onClick={/* 查看整桌訂單 */ () => setActiveTab('ORDERS')}
            className={`py-2 text-sm font-medium rounded-lg flex items-center justify-center gap-1.5 transition ${activeTab === 'ORDERS'
                ? 'bg-white text-orange-600 shadow-sm'
                : 'text-slate-600'
              }`}
          >
            <ClipboardList className="w-4 h-4" />
            已點紀錄 ({orders.length})
          </button>
        </div>
      </header>

      {closed && (
        <p className="m-4 p-3 rounded-xl bg-emerald-50 text-emerald-800 text-sm">
          本桌已結帳，感謝您的光臨！目前僅供查看。
        </p>
      )}

      {activeTab === 'MENU' && (
        <DishList menu={menu} quantities={quantities} readOnly={locked}
          open={/* 開啟餐點規格 */ item => setDetail({ id: item.id })}
          add={/* 直接加入一份無規格餐點 */ item => saveLine({ menuItem: item, choices: [], note: '', quantity: 1 })} />
      )}
      {selected && !locked && (
        <DishDialog item={selected} groups={itemGroups(selected, menu.groups)} line={detail?.line}
          remaining={remaining} close={/* 結束這次編輯 */ () => setDetail(null)} save={saveLine} />
      )}

      {/* 分頁二：已送出訂單 */}
      {activeTab === 'ORDERS' && (
        <main className="p-4 space-y-3">
          {!closed && orders.length > 0 && <p className="text-right text-sm font-bold text-orange-800">本桌未結帳 NT$ {balance}</p>}
          {mine.length > 0 && orders.length > 1 && <button aria-pressed={mineOnly}
          onClick={/* 切換個人與全桌紀錄 */ () => setMineOnly(!mineOnly)}
            className="rounded-full bg-slate-900 px-4 py-2 text-sm font-semibold text-white">{mineOnly ? '查看全桌' : '只看我的'}</button>}
          {orders.length === 0 ? (
            <div className="bg-white rounded-2xl p-8 text-center text-slate-400 border border-slate-200">
              目前尚未送出任何訂單，快去挑選想吃的餐點吧！
            </div>
          ) : (
            orders.filter(/* 依本分頁保存的編號篩選 */ order => !mineOnly || mine.includes(order.id)).map(/* 顯示訂單與各品項進度 */ (order) => {
              // 訂單狀態標籤，未知代碼以原值顯示。
              const badge = ORDER_STATUS_LABEL[order.status] || {
                text: order.status,
                color: 'bg-slate-100 text-slate-700',
              };
              return (
                <div
                  key={order.id}
                  className="bg-white rounded-2xl p-4 border border-slate-200 space-y-3"
                >
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <div>
                      <p className="break-all text-xs font-mono text-slate-500">{order.order_no}</p>
                      <p className="text-xs text-slate-400">
                        {dayjs(order.created_at).format('HH:mm:ss')}
                      </p>
                    </div>
                    <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${badge.color}`}>
                      {badge.text}
                    </span>
                  </div>

                  {order.guest_label && <p className="break-all text-sm font-bold">點餐人 · {order.guest_label}</p>}
                  <OrderLines items={order.items} />

                  {order.note && (
                    <p className="text-xs bg-slate-50 text-slate-600 p-2 rounded-lg">
                      備註：{order.note}
                    </p>
                  )}

                  <div className="flex justify-between items-center pt-2 border-t border-slate-100 font-bold text-slate-900">
                    <span>本單小計</span>
                    <span className="text-orange-600">NT$ {order.total_amount}</span>
                  </div>
                </div>
              );
            })
          )}
        </main>
      )}

      {/* 底部浮動購物車列 */}
      {!closed && totalCount > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 w-[calc(100%-2rem)] max-w-md z-30">
          <button
            onClick={/* 展開購物車 */ () => setIsCartOpen(true)}
            className="w-full bg-slate-900 hover:bg-slate-800 text-white rounded-2xl px-5 py-3.5 shadow-xl flex items-center justify-between transition"
          >
            <div className="flex items-center gap-3">
              <div className="relative">
                <ShoppingBag className="w-5 h-5" />
                <span className="absolute -top-2 -right-2 bg-orange-500 text-white text-[10px] font-bold w-4 h-4 rounded-full flex items-center justify-center">
                  {totalCount}
                </span>
              </div>
              <span className="font-semibold">查看購物車</span>
            </div>
            <span className="font-bold text-orange-400">NT$ {totalPrice}</span>
          </button>
        </div>
      )}

      {/* 購物車確認抽屜 Modal */}
      {!closed && isCartOpen && (
        <div role="dialog" aria-modal="true" aria-label="確認餐點" className="fixed inset-0 z-40 bg-black/50 flex items-end justify-center">
          <div className="bg-white w-full max-w-md rounded-t-3xl p-5 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-lg font-bold text-slate-900">確認餐點 ({tableCode} 桌)</h3>
              <button
                disabled={submitting}
                aria-label="關閉購物車"
                onClick={/* 收起購物車 */ () => setIsCartOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <input aria-label="點餐人" placeholder="點餐人或座位（選填，同桌可見）" value={guestLabel} disabled={locked}
              onChange={/* 保存本次點餐稱呼 */ event => setGuestLabel(event.target.value)} maxLength={20} className="w-full rounded-xl border border-slate-200 p-3 text-sm" />
            <CartLines cart={cart} locked={locked} quantities={quantities} currentItems={currentItems}
              changed={changed} edit={/* 以原本的規格和份數開啟視窗 */ line => setDetail({ id: line.menuItem.id, line })} change={changeQuantity} />

            <div>
              <label htmlFor="order-note" className="block text-xs font-medium text-slate-600 mb-1">
                整筆訂單備註（選填）
              </label>
              <textarea id="order-note" aria-label="整筆訂單備註"
                rows={2}
                maxLength={255}
                disabled={submitting || !!pending}
                value={note}
                onChange={/* 更新整單備註 */ (e) => setNote(e.target.value)}
                placeholder="輸入給廚房的備註..."
                className="w-full rounded-xl border border-slate-200 p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-orange-400"
              />
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-slate-100">
              <span className="text-slate-600 font-medium">本次小計</span>
              <span className="text-xl font-bold text-orange-600">NT$ {totalPrice}</span>
            </div>

            {!locked && balance > 0 && <p className="text-right text-xs text-slate-600">
              本桌未結帳 NT$ {balance} · 含本次 NT$ {(cents(balance) + cents(totalPrice)) / 100}
            </p>}
            {pending ? (
              <p role="status" className="rounded-xl p-3 bg-amber-50 text-sm text-amber-900">
                上次送單結果尚未確認。重試會沿用同一筆訂單，不會重複扣庫存。
              </p>
            ) : unavailable ? (
              <p role="alert" className="text-sm text-rose-700">
                「{unavailable.menuItem.name}」{currentItems.get(unavailable.menuItem.id)?.kitchen_sold_out
                  ? '已售完，請移除後再送單。' : '已停售或庫存不足，請減少份數或移除。'}
              </p>
            ) : null}
            <button
              onClick={handleSubmitOrder}
              disabled={submitting || !cart.length || (!pending && invalid)}
              className="w-full py-3.5 rounded-xl bg-orange-500 hover:bg-orange-600 disabled:bg-slate-300 text-white font-bold text-base transition"
            >
              {submitting ? '送單中...' : pending ? '重試同一筆訂單' : '確認送出訂單'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
