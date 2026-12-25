import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import axios from 'axios';
import dayjs from 'dayjs';
import {
  ShoppingBag,
  Plus,
  Minus,
  ClipboardList,
  UtensilsCrossed,
  X,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { createSocket } from '../../lib/socket';
import { useLatestRequest } from '../../lib/useLatestRequest';
import type { CartItem, Category, MenuItem, OrderRecord, TableStatus } from '../../types';

const ORDER_STATUS_LABEL: Record<string, { text: string; color: string }> = {
  PENDING: { text: '等待接單', color: 'bg-amber-100 text-amber-800' },
  PREPARING: { text: '廚房製作中', color: 'bg-blue-100 text-blue-800' },
  READY: { text: '製作完成待出餐', color: 'bg-emerald-100 text-emerald-800' },
  SERVED: { text: '已上菜', color: 'bg-slate-100 text-slate-700' },
  CANCELLED: { text: '已取消', color: 'bg-rose-100 text-rose-800' },
  PAID: { text: '已結帳', color: 'bg-purple-100 text-purple-800' },
};

interface Attempt {
  requestId: string;
  cart: CartItem[];
  note: string;
}

function newRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
}

function loadAttempt(key: string): Attempt | null {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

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

export default function CustomerOrderPage() {
  const { tableCode = '' } = useParams();
  const { hash, search } = useLocation();
  // 既有的 ?token= 連結仍可使用到該桌清桌為止。
  const token = new URLSearchParams(hash.slice(1)).get('token') ?? new URLSearchParams(search).get('token') ?? '';

  return <TableOrder key={`${tableCode}:${token}`} tableCode={tableCode} token={token} />;
}

function TableOrder({ tableCode, token }: { tableCode: string; token: string }) {
  const socket = useMemo(() => createSocket({ tableCode, sessionToken: token }), [tableCode, token]);
  const storageKey = `pending-order:${tableCode}:${token}`;
  const [pending, setPending] = useState(() => loadAttempt(storageKey));
  const [categories, setCategories] = useState<Category[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | 'ALL'>('ALL');

  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [cart, setCart] = useState<CartItem[]>(pending?.cart ?? []);
  const [note, setNote] = useState(pending?.note ?? '');

  const [activeTab, setActiveTab] = useState<'MENU' | 'ORDERS'>('MENU');
  const [isCartOpen, setIsCartOpen] = useState(!!pending);

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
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
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const beginSessionRequest = useLatestRequest();
  const beginMenuRequest = useLatestRequest();
  const sessionLoaded = useRef(false);
  const sending = useRef(false);
  const [closed, setClosed] = useState(false);

  const refreshMenu = useCallback(async () => {
    const signal = beginMenuRequest();
    try {
      const { data } = await axios.get<{ categories: Category[]; items: MenuItem[] }>('/api/menu', { signal });
      if (!signal.aborted) {
        setCategories(data.categories);
        setMenuItems(data.items);
      }
    } catch {
      if (!signal.aborted) {
        showToast('菜單暫時無法更新，請重新整理');
      }
    }
  }, [showToast, beginMenuRequest]);

  const refreshSession = useCallback(async () => {
    const signal = beginSessionRequest();
    try {
      const { data } = await axios.get<{ table: { status: TableStatus }; orders: OrderRecord[] }>(
        `/api/tables/${encodeURIComponent(tableCode)}/session`, { headers: { 'X-Table-Session': token }, signal }
      );
      if (signal.aborted) {
        return;
      }
      sessionLoaded.current = true;
      setOrders(data.orders);
      const paid = data.table.status === 'NEEDS_CLEANING';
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

  useEffect(() => {
    const sync = () => {
      void refreshSession();
      void refreshMenu();
    };
    const handleConnect = () => {
      socket.emit('join_table', { tableCode, sessionToken: token }, sync);
    };
    const handleStatusUpdated = ({ status }: { status: OrderRecord['status'] }) => {
      if (status === 'PREPARING') {
        showToast('廚房已接單，開始製作您的餐點！');
      } else if (status === 'READY') {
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
    socket.on('order_status_updated', handleStatusUpdated);
    socket.on('session_reset', handleReset);
    if (socket.connected) {
      handleConnect();
    } else {
      socket.connect();
    }
    return () => {
      socket.off('connect', handleConnect);
      socket.off('connect_error', refreshSession);
      socket.off('menu_updated', refreshMenu);
      socket.off('order_created', refreshSession);
      socket.off('order_status_updated', handleStatusUpdated);
      socket.off('session_reset', handleReset);
      socket.disconnect();
    };
  }, [socket, tableCode, token, refreshMenu, refreshSession, showToast, storageKey, beginSessionRequest]);

  const filteredItems = useMemo(() => {
    if (selectedCategoryId === 'ALL') {
      return menuItems;
    }
    return menuItems.filter((item) => item.category_id === selectedCategoryId);
  }, [menuItems, selectedCategoryId]);

  const getCartQty = (menuItemId: number) =>
    cart.find((c) => c.menuItem.id === menuItemId)?.quantity || 0;

  const currentItems = new Map(menuItems.map((item) => [item.id, item]));
  const unavailable = cart.find(({ menuItem, quantity }) => {
    const current = currentItems.get(menuItem.id);
    return !current || (current.stock !== null && current.stock < quantity);
  });
  const priceChanged = cart.some(({ menuItem }) => {
    const current = currentItems.get(menuItem.id);
    return current && Number(current.price) !== Number(menuItem.price);
  });

  const updateCart = (menuItem: MenuItem, delta: number) => {
    if (closed || submitting || pending) {
      return;
    }
    const item = currentItems.get(menuItem.id);
    if (delta > 0 && (!item || (item.stock !== null && getCartQty(item.id) + delta > item.stock))) {
      showToast(`「${menuItem.name}」庫存不足`);
      return;
    }
    setCart((prev) => {
      const target = prev.find((c) => c.menuItem.id === menuItem.id);
      const quantity = (target?.quantity ?? 0) + delta;
      if (quantity <= 0) {
        return prev.filter((c) => c.menuItem.id !== menuItem.id);
      }
      if (target) {
        return prev.map((c) => c.menuItem.id === menuItem.id ? { ...c, quantity } : c);
      }
      return [...prev, { menuItem, quantity }];
    });
  };

  const totalCount = cart.reduce((sum, c) => sum + c.quantity, 0);
  const totalPrice = cart.reduce((sum, c) =>
    sum + Math.round(Number(c.menuItem.price) * 100) * c.quantity, 0) / 100;

  const handleSubmitOrder = async () => {
    if (!cart.length || sending.current || closed || (!pending && (unavailable || priceChanged))) {
      return;
    }
    sending.current = true;
    setSubmitting(true);
    const attempt = pending ?? { requestId: newRequestId(), cart, note };
    saveAttempt(storageKey, attempt);
    try {
      const { data } = await axios.post<{ message: string; order: OrderRecord }>('/api/orders', {
        tableCode,
        sessionToken: token,
        requestId: attempt.requestId,
        note: attempt.note,
        items: attempt.cart.map((c) => ({
          menuItemId: c.menuItem.id,
          quantity: c.quantity,
          expectedUnitPrice: Number(c.menuItem.price),
        })),
      }, { timeout: 15000 });

      saveAttempt(storageKey, null);
      setPending(null);
      setOrders((prev) => prev.some((o) => o.id === data.order.id) ? prev : [data.order, ...prev]);
      setCart([]);
      setNote('');
      setIsCartOpen(false);
      setActiveTab('ORDERS');
      showToast(data.message);
    } catch (err) {
      const response = axios.isAxiosError(err) ? err.response : undefined;
      if (response && [400, 403, 404, 409].includes(response.status)) {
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
          <button onClick={() => window.location.reload()} className="mt-3 text-sm font-bold text-orange-700">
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
          <div>
            <h1 className="text-lg font-bold text-slate-900">饗味小館 QR 點餐</h1>
            <p className="text-xs text-slate-500">掃碼點餐，現點現做</p>
          </div>
          <span className="px-3 py-1 rounded-full bg-orange-100 text-orange-700 font-bold text-sm">
            桌號 {tableCode}
          </span>
        </div>

        {/* 菜單 / 已點訂單 頁籤切換 */}
        <div className="grid grid-cols-2 gap-2 bg-slate-100 p-1 rounded-xl">
          <button
            onClick={() => setActiveTab('MENU')}
            className={`py-2 text-sm font-medium rounded-lg flex items-center justify-center gap-1.5 transition ${activeTab === 'MENU'
                ? 'bg-white text-orange-600 shadow-sm'
                : 'text-slate-600'
              }`}
          >
            <UtensilsCrossed className="w-4 h-4" />
            瀏覽菜單
          </button>
          <button
            onClick={() => setActiveTab('ORDERS')}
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

      {/* 分頁一：菜單 */}
      {activeTab === 'MENU' && (
        <main className="p-4 space-y-4">
          {/* 分類橫向列 */}
          <div className="flex gap-2 overflow-x-auto pb-1">
            <button
              onClick={() => setSelectedCategoryId('ALL')}
              className={`px-3.5 py-1.5 rounded-full text-sm font-medium shrink-0 transition ${selectedCategoryId === 'ALL'
                  ? 'bg-orange-500 text-white'
                  : 'bg-white text-slate-600 border border-slate-200'
                }`}
            >
              全部餐點
            </button>
            {categories.map((cat) => (
              <button
                key={cat.id}
                onClick={() => setSelectedCategoryId(cat.id)}
                className={`px-3.5 py-1.5 rounded-full text-sm font-medium shrink-0 transition ${selectedCategoryId === cat.id
                    ? 'bg-orange-500 text-white'
                    : 'bg-white text-slate-600 border border-slate-200'
                  }`}
              >
                {cat.name}
              </button>
            ))}
          </div>

          {/* 餐點列表 */}
          <div className="space-y-3">
            {filteredItems.map((item) => {
              const qty = getCartQty(item.id);
              const isSoldOut = item.stock !== null && item.stock <= 0;

              return (
                <div
                  key={item.id}
                  className="bg-white rounded-2xl p-4 border border-slate-200/80 shadow-xs flex justify-between gap-3"
                >
                  <div className="space-y-1 flex-1">
                    <div className="flex items-center gap-2">
                      <h2 className="font-bold text-slate-800">{item.name}</h2>
                      {item.stock !== null && (
                        <span
                          className={`text-xs px-2 py-0.5 rounded-full ${isSoldOut
                              ? 'bg-slate-200 text-slate-500'
                              : 'bg-rose-50 text-rose-600'
                            }`}
                        >
                          {isSoldOut ? '已售完' : `限量剩 ${item.stock} 份`}
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <p className="text-xs text-slate-500 leading-relaxed">
                        {item.description}
                      </p>
                    )}
                    <p className="text-base font-bold text-orange-600 pt-1">
                      NT$ {Number(item.price)}
                    </p>
                  </div>

                  {/* 加減按鈕 */}
                  <div className="flex items-end">
                    {closed || pending ? null : isSoldOut ? (
                      <span className="text-xs font-medium text-slate-400 px-2 py-1">
                        售罄
                      </span>
                    ) : qty === 0 ? (
                      <button
                        onClick={() => updateCart(item, 1)}
                        className="w-8 h-8 rounded-full bg-orange-500 hover:bg-orange-600 text-white flex items-center justify-center transition"
                        aria-label={`加入 ${item.name}`}
                      >
                        <Plus className="w-4 h-4" />
                      </button>
                    ) : (
                      <div className="flex items-center gap-2 bg-orange-50 rounded-full p-1">
                        <button
                          onClick={() => updateCart(item, -1)}
                          className="w-7 h-7 rounded-full bg-white text-orange-600 border border-orange-200 flex items-center justify-center"
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>
                        <span className="text-sm font-bold text-slate-800 min-w-4 text-center">
                          {qty}
                        </span>
                        <button
                          onClick={() => updateCart(item, 1)}
                          className="w-7 h-7 rounded-full bg-orange-500 text-white flex items-center justify-center"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </main>
      )}

      {/* 分頁二：已送出訂單 */}
      {activeTab === 'ORDERS' && (
        <main className="p-4 space-y-3">
          {orders.length === 0 ? (
            <div className="bg-white rounded-2xl p-8 text-center text-slate-400 border border-slate-200">
              目前尚未送出任何訂單，快去挑選想吃的餐點吧！
            </div>
          ) : (
            orders.map((order) => {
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

                  <ul className="space-y-1.5 text-sm">
                    {order.items.map((item, idx) => (
                      <li key={item.id ?? idx} className="flex justify-between text-slate-700">
                        <span>
                          {item.item_name_snapshot} × {item.quantity}
                        </span>
                        <span className="font-medium">
                          NT$ {Math.round(Number(item.unit_price_snapshot) * 100) * item.quantity / 100}
                        </span>
                      </li>
                    ))}
                  </ul>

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
            onClick={() => setIsCartOpen(true)}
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
        <div className="fixed inset-0 z-40 bg-black/50 flex items-end justify-center">
          <div className="bg-white w-full max-w-md rounded-t-3xl p-5 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-lg font-bold text-slate-900">確認餐點 ({tableCode} 桌)</h3>
              <button
                disabled={submitting}
                onClick={() => setIsCartOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3">
              {cart.map(({ menuItem, quantity }) => (
                <div key={menuItem.id} className="flex items-center justify-between">
                  <div>
                    <p className="font-medium text-slate-800">{menuItem.name}</p>
                    <p className="text-xs text-slate-500">
                      NT$ {Number(menuItem.price)} / 份
                    </p>
                    {!pending && currentItems.has(menuItem.id) &&
                      Number(currentItems.get(menuItem.id)?.price) !== Number(menuItem.price) && (
                        <p className="text-xs text-rose-700">新售價 NT$ {Number(currentItems.get(menuItem.id)?.price)}</p>
                      )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      disabled={submitting || !!pending}
                      onClick={() => updateCart(menuItem, -1)}
                      className="w-7 h-7 rounded-full border border-slate-200 flex items-center justify-center text-slate-600"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>
                    <span className="w-5 text-center text-sm font-bold">{quantity}</span>
                    <button
                      disabled={submitting || !!pending}
                      onClick={() => updateCart(menuItem, 1)}
                      className="w-7 h-7 rounded-full bg-orange-500 text-white flex items-center justify-center"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                餐點備註（選填，如：不要蔥、少冰、過敏食材）
              </label>
              <textarea
                rows={2}
                maxLength={255}
                disabled={submitting || !!pending}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="輸入給廚房的備註..."
                className="w-full rounded-xl border border-slate-200 p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-orange-400"
              />
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-slate-100">
              <span className="text-slate-600 font-medium">應付總計</span>
              <span className="text-xl font-bold text-orange-600">NT$ {totalPrice}</span>
            </div>

            {pending ? (
              <p role="status" className="rounded-xl p-3 bg-amber-50 text-sm text-amber-900">
                上次送單結果尚未確認。重試會沿用同一筆訂單，不會重複扣庫存。
              </p>
            ) : unavailable ? (
              <p role="alert" className="text-sm text-rose-700">
                「{unavailable.menuItem.name}」已停售或庫存不足，請減少份數或移除。
              </p>
            ) : priceChanged && (
              <button
                className="w-full rounded-xl p-3 bg-amber-50 text-sm font-bold text-amber-900"
                onClick={() => setCart(cart.map((line) => ({
                  ...line, menuItem: currentItems.get(line.menuItem.id) ?? line.menuItem,
                })))}
              >
                售價有變動，點此套用新價格後再確認
              </button>
            )}
            <button
              onClick={handleSubmitOrder}
              disabled={submitting || !cart.length || (!pending && (!!unavailable || priceChanged))}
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
