import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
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
import { socket } from '../../lib/socket';
import type { CartItem, Category, MenuItem, OrderRecord } from '../../types';

const ORDER_STATUS_LABEL: Record<string, { text: string; color: string }> = {
  PENDING: { text: '等待接單', color: 'bg-amber-100 text-amber-800' },
  PREPARING: { text: '廚房製作中', color: 'bg-blue-100 text-blue-800' },
  READY: { text: '製作完成待出餐', color: 'bg-emerald-100 text-emerald-800' },
  SERVED: { text: '已上菜', color: 'bg-slate-100 text-slate-700' },
  PAID: { text: '已結帳', color: 'bg-purple-100 text-purple-800' },
};

export default function CustomerOrderPage() {
  const { tableCode = '' } = useParams();
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') || '';

  const [categories, setCategories] = useState<Category[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | 'ALL'>('ALL');

  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [note, setNote] = useState('');

  const [activeTab, setActiveTab] = useState<'MENU' | 'ORDERS'>('MENU');
  const [isCartOpen, setIsCartOpen] = useState(false);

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

  const fetchSessionAndMenu = useCallback(async () => {
    const [sessionRes, menuRes] = await Promise.all([
      axios.get(`/api/tables/${tableCode}/session`, { params: { token } }),
      axios.get('/api/menu'),
    ]);
    return {
      orders: (sessionRes.data.orders || []) as OrderRecord[],
      categories: (menuRes.data.categories || []) as Category[],
      items: (menuRes.data.items || []) as MenuItem[],
    };
  }, [tableCode, token]);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      try {
        const data = await fetchSessionAndMenu();
        if (cancelled) return;
        setOrders(data.orders);
        setCategories(data.categories);
        setMenuItems(data.items);
        setErrorMsg(null);
      } catch (err) {
        if (cancelled) return;
        if (axios.isAxiosError(err) && err.response?.data?.message) {
          setErrorMsg(err.response.data.message);
        } else {
          setErrorMsg('無法載入點餐頁面，請確認網路連線或重新掃描 QR Code');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    init();

    return () => {
      cancelled = true;
    };
  }, [fetchSessionAndMenu]);

  useEffect(() => {
    if (!tableCode || !token) return;

    const roomName = `table:${tableCode}`;

    const handleConnect = () => {
      socket.emit('join_room', roomName);
    };

    // 同桌其他人送出新單時，自動插進「已點紀錄」
    const handleOrderCreated = (newOrder: OrderRecord) => {
      setOrders((prev) => {
        if (prev.some((o) => o.id === newOrder.id)) return prev;
        return [newOrder, ...prev];
      });
    };

    // 廚房或外場更新訂單狀態時，即時更新對應訂單的狀態標籤
    const handleStatusUpdated = (payload: {
      orderId: number;
      status: OrderRecord['status'];
    }) => {
      setOrders((prev) =>
        prev.map((o) =>
          o.id === payload.orderId ? { ...o, status: payload.status } : o
        )
      );
      if (payload.status === 'PREPARING') {
        showToast('廚房已接單，開始製作您的餐點！');
      } else if (payload.status === 'READY') {
        showToast('您的餐點已製作完成，即將為您送上！');
      }
    };

    // 外場清桌重置 Token 時，立即讓舊頁面失效
    const handleSessionReset = (payload: { message?: string }) => {
      setErrorMsg(
        payload.message || '本桌已完成結帳與清桌，如需再次點餐請重新掃描桌上 QR Code。'
      );
    };

    socket.on('connect', handleConnect);
    socket.on('order_created', handleOrderCreated);
    socket.on('order_status_updated', handleStatusUpdated);
    socket.on('session_reset', handleSessionReset);

    if (socket.connected) {
      handleConnect();
    } else {
      socket.connect();
    }

    return () => {
      socket.off('connect', handleConnect);
      socket.off('order_created', handleOrderCreated);
      socket.off('order_status_updated', handleStatusUpdated);
      socket.off('session_reset', handleSessionReset);
    };
  }, [tableCode, token, showToast]);

  const filteredItems = useMemo(() => {
    if (selectedCategoryId === 'ALL') return menuItems;
    return menuItems.filter((item) => item.category_id === selectedCategoryId);
  }, [menuItems, selectedCategoryId]);

  const getCartQty = (menuItemId: number) =>
    cart.find((c) => c.menuItem.id === menuItemId)?.quantity || 0;

  const updateCart = (menuItem: MenuItem, delta: number) => {
    const existing = cart.find((c) => c.menuItem.id === menuItem.id);
    const currentQty = existing ? existing.quantity : 0;
    const nextQty = currentQty + delta;

    if (menuItem.stock !== null && nextQty > menuItem.stock) {
      showToast(`「${menuItem.name}」目前最多僅剩 ${menuItem.stock} 份`);
      return;
    }

    setCart((prev) => {
      const target = prev.find((c) => c.menuItem.id === menuItem.id);
      const qty = (target ? target.quantity : 0) + delta;

      if (qty <= 0) {
        return prev.filter((c) => c.menuItem.id !== menuItem.id);
      }
      if (target) {
        return prev.map((c) =>
          c.menuItem.id === menuItem.id ? { ...c, quantity: qty } : c
        );
      }
      return [...prev, { menuItem, quantity: qty }];
    });
  };

  const totalCount = useMemo(() => cart.reduce((sum, c) => sum + c.quantity, 0), [cart]);
  const totalPrice = useMemo(
    () => cart.reduce((sum, c) => sum + Number(c.menuItem.price) * c.quantity, 0),
    [cart]
  );

  const handleSubmitOrder = async () => {
    if (cart.length === 0 || submitting) return;
    setSubmitting(true);
    try {
      await axios.post('/api/orders', {
        tableCode,
        sessionToken: token,
        note,
        items: cart.map((c) => ({
          menuItemId: c.menuItem.id,
          quantity: c.quantity,
        })),
      });

      setCart([]);
      setNote('');
      setIsCartOpen(false);
      showToast('點餐成功！訂單已送往廚房');

      // 重新拉取最新庫存與已點清單
      const latest = await fetchSessionAndMenu();
      setOrders(latest.orders);
      setCategories(latest.categories);
      setMenuItems(latest.items);
      setActiveTab('ORDERS');
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.message) {
        showToast(err.response.data.message);
      } else {
        showToast('送單失敗，請稍後再試');
      }
    } finally {
      setSubmitting(false);
    }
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
                    {isSoldOut ? (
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
                      <p className="text-xs font-mono text-slate-500">{order.order_no}</p>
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
                          NT$ {Number(item.unit_price_snapshot) * item.quantity}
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
      {totalCount > 0 && (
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
      {isCartOpen && (
        <div className="fixed inset-0 z-40 bg-black/50 flex items-end justify-center">
          <div className="bg-white w-full max-w-md rounded-t-3xl p-5 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-lg font-bold text-slate-900">確認餐點 ({tableCode} 桌)</h3>
              <button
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
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => updateCart(menuItem, -1)}
                      className="w-7 h-7 rounded-full border border-slate-200 flex items-center justify-center text-slate-600"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>
                    <span className="w-5 text-center text-sm font-bold">{quantity}</span>
                    <button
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

            <button
              onClick={handleSubmitOrder}
              disabled={submitting}
              className="w-full py-3.5 rounded-xl bg-orange-500 hover:bg-orange-600 disabled:bg-slate-300 text-white font-bold text-base transition"
            >
              {submitting ? '送單中...' : '確認送出訂單'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}