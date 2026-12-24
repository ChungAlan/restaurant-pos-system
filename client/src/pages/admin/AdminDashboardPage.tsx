import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  Download,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  ShoppingBag,
  TrendingUp,
  UtensilsCrossed,
  Wallet,
} from 'lucide-react';
import type { Category, MenuItem } from '../../types';

interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: 'ADMIN' | 'KITCHEN' | 'CASHIER';
}

interface AnalyticsData {
  days: number;
  kpi: {
    totalRevenue: number;
    paidOrderCount: number;
    avgOrderValue: number;
    totalItemsSold: number;
  };
  dailyRevenue: Array<{ date: string; revenue: number; orderCount: number }>;
  topItems: Array<{ name: string; totalQty: number; totalRevenue: number }>;
  hourlyDistribution: Array<{ hour: string; orderCount: number; revenue: number }>;
  paymentMethods: Array<{
    method: 'CASH' | 'CARD' | 'LINE_PAY';
    count: number;
    totalAmount: number;
  }>;
}

const PAYMENT_LABELS: Record<'CASH' | 'CARD' | 'LINE_PAY', string> = {
  CASH: '現金',
  CARD: '信用卡',
  LINE_PAY: 'LINE Pay',
};

const TOKEN_STORAGE_KEY = 'restaurant_admin_jwt';

export default function AdminDashboardPage() {
  const [token, setToken] = useState<string>(() => localStorage.getItem(TOKEN_STORAGE_KEY) || '');
  const [user, setUser] = useState<AuthUser | null>(null);

  // 登入表單狀態
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  // 後台分頁與資料
  const [activeTab, setActiveTab] = useState<'ANALYTICS' | 'MENU'>('ANALYTICS');
  const [days, setDays] = useState<7 | 30 | 90>(7);
  const [analytics, setAnalytics] = useState<AnalyticsData | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [loadingData, setLoadingData] = useState(false);

  // 新增餐點表單
  const [newName, setNewName] = useState('');
  const [newCategoryId, setNewCategoryId] = useState<number>(1);
  const [newPrice, setNewPrice] = useState('');
  const [newStock, setNewStock] = useState('');
  const [newDesc, setNewDesc] = useState('');

  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const handleLogout = useCallback(() => {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setToken('');
    setUser(null);
    setAnalytics(null);
  }, []);

  const fetchDashboardData = useCallback(
    async (authToken: string, targetDays: number) => {
      const headers = { Authorization: `Bearer ${authToken}` };
      const [meRes, analyticsRes, menuRes] = await Promise.all([
        axios.get<{ user: AuthUser }>('/api/auth/me', { headers }),
        axios.get<AnalyticsData>('/api/admin/analytics', {
          headers,
          params: { days: targetDays },
        }),
        axios.get<{ categories: Category[]; items: MenuItem[] }>('/api/admin/menu', {
          headers,
        }),
      ]);

      return {
        user: meRes.data.user,
        analytics: analyticsRes.data,
        categories: menuRes.data.categories || [],
        items: menuRes.data.items || [],
      };
    },
    []
  );

  useEffect(() => {
    if (!token) return;
    let cancelled = false;

    async function load() {
      try {
        const data = await fetchDashboardData(token, days);
        if (cancelled) return;
        setUser(data.user);
        setAnalytics(data.analytics);
        setCategories(data.categories);
        setMenuItems(data.items);
        if (data.categories.length > 0) {
          setNewCategoryId((prev) => prev || data.categories[0].id);
        }
      } catch (err) {
        if (cancelled) return;
        if (axios.isAxiosError(err) && (err.response?.status === 401 || err.response?.status === 403)) {
          handleLogout();
        }
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [token, days, fetchDashboardData, handleLogout]);

  const handleManualRefresh = async () => {
    if (!token || loadingData) return;
    setLoadingData(true);
    try {
      const data = await fetchDashboardData(token, days);
      setAnalytics(data.analytics);
      setCategories(data.categories);
      setMenuItems(data.items);
      showToast('報表與菜單資料已更新');
    } catch {
      showToast('刷新失敗，請稍後再試');
    } finally {
      setLoadingData(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loggingIn) return;
    setLoggingIn(true);
    setLoginError(null);
    try {
      const res = await axios.post<{ token: string; user: AuthUser }>('/api/auth/login', {
        username,
        password,
      });

      if (res.data.user.role !== 'ADMIN') {
        setLoginError('此帳號非老闆管理員權限，無法進入營運報表後台');
        return;
      }

      localStorage.setItem(TOKEN_STORAGE_KEY, res.data.token);
      setToken(res.data.token);
      setUser(res.data.user);
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.message) {
        setLoginError(err.response.data.message);
      } else {
        setLoginError('登入失敗，請檢查網路連線');
      }
    } finally {
      setLoggingIn(false);
    }
  };

  const handleExportCsv = async () => {
    if (!token) return;
    try {
      const res = await axios.get('/api/admin/analytics/export', {
        headers: { Authorization: `Bearer ${token}` },
        params: { days },
        responseType: 'blob',
      });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = `restaurant-revenue-${days}d.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      showToast('CSV 報表已下載');
    } catch {
      showToast('匯出 CSV 失敗');
    }
  };

  const handleAddMenuItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    try {
      await axios.post(
        '/api/admin/menu',
        {
          categoryId: newCategoryId,
          name: newName,
          price: Number(newPrice),
          stock: newStock.trim() === '' ? null : Number(newStock),
          description: newDesc,
        },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      setNewName('');
      setNewPrice('');
      setNewStock('');
      setNewDesc('');
      showToast('新增餐點成功，顧客點餐頁將同步顯示');
      const data = await fetchDashboardData(token, days);
      setMenuItems(data.items);
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.message) {
        showToast(err.response.data.message);
      } else {
        showToast('新增餐點失敗');
      }
    }
  };

  const handleUpdateMenuItem = async (
    itemId: number,
    patch: { price?: number; stock?: number | null; isAvailable?: boolean }
  ) => {
    if (!token) return;
    try {
      await axios.patch(`/api/admin/menu/${itemId}`, patch, {
        headers: { Authorization: `Bearer ${token}` },
      });
      showToast('餐點設定已更新');
      const data = await fetchDashboardData(token, days);
      setMenuItems(data.items);
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.message) {
        showToast(err.response.data.message);
      } else {
        showToast('更新失敗');
      }
    }
  };

  // 未登入畫面：JWT 登入卡（含一鍵測試登入按鈕）
  if (!token) {
    return (
      <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white rounded-3xl shadow-sm border border-slate-200 p-8 space-y-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="p-2.5 rounded-2xl bg-slate-900 text-white">
                <Lock className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-slate-900">老闆管理後台登入</h1>
                <p className="text-xs text-slate-500">JWT + RBAC 管理員權限驗證</p>
              </div>
            </div>
            <Link to="/" className="text-xs text-slate-500 hover:text-slate-800 underline">
              回首頁
            </Link>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">帳號</label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="輸入管理員帳號"
                className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">密碼</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="輸入密碼"
                className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900"
                required
              />
            </div>

            {loginError && (
              <p className="text-xs text-rose-600 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
                {loginError}
              </p>
            )}

            <button
              type="submit"
              disabled={loggingIn}
              className="w-full py-3 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white font-bold text-sm transition"
            >
              {loggingIn ? '驗證中...' : '登入營運後台'}
            </button>
          </form>

          {/* 面試展示用快速填入 */}
          <div className="pt-4 border-t border-slate-100 space-y-2">
            <p className="text-xs text-slate-400 font-semibold">Demo 測試帳號快速填入</p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setUsername('boss');
                  setPassword('123456');
                }}
                className="py-2 px-3 rounded-xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-xs font-bold text-orange-700 transition"
              >
                填入老闆帳號 (boss)
              </button>
              <button
                type="button"
                onClick={() => {
                  setUsername('chef');
                  setPassword('123456');
                }}
                className="py-2 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-600 transition"
              >
                測試無權限帳號 (chef)
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const maxTopQty = analytics?.topItems[0]?.totalQty || 1;
  const totalPayAmount =
    analytics?.paymentMethods.reduce((sum, p) => sum + p.totalAmount, 0) || 1;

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
          <BarChart3 className="w-7 h-7 text-indigo-600" />
          <div>
            <h1 className="text-xl font-bold text-slate-900">老闆營運分析與菜單後台</h1>
            <p className="text-xs text-slate-500">
              登入身分：{user?.displayName || '管理員'}（{user?.role || 'ADMIN'}）
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {/* 分頁切換 */}
          <div className="bg-slate-100 p-1 rounded-xl flex gap-1">
            <button
              onClick={() => setActiveTab('ANALYTICS')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition ${
                activeTab === 'ANALYTICS'
                  ? 'bg-white text-indigo-600 shadow-xs'
                  : 'text-slate-600'
              }`}
            >
              營運報表
            </button>
            <button
              onClick={() => setActiveTab('MENU')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition ${
                activeTab === 'MENU'
                  ? 'bg-white text-indigo-600 shadow-xs'
                  : 'text-slate-600'
              }`}
            >
              菜單與庫存 ({menuItems.length})
            </button>
          </div>

          <button
            onClick={handleManualRefresh}
            disabled={loadingData}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingData ? 'animate-spin' : ''}`} />
            刷新
          </button>

          <button
            onClick={handleLogout}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-600"
          >
            <LogOut className="w-3.5 h-3.5" />
            登出
          </button>
        </div>
      </header>

      {/* 分頁一：營運報表 */}
      {activeTab === 'ANALYTICS' && (
        <main className="flex-1 p-6 max-w-7xl w-full mx-auto space-y-6">
          {/* 時間區間與匯出操作列 */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              {([7, 30, 90] as const).map((d) => (
                <button
                  key={d}
                  onClick={() => setDays(d)}
                  className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
                    days === d
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  近 {d} 天
                </button>
              ))}
            </div>

            <button
              onClick={handleExportCsv}
              className="flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition"
            >
              <Download className="w-4 h-4" />
              匯出營收明細 CSV（Excel 相容）
            </button>
          </div>

          {/* 4 張 KPI 卡片 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
              <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
                <span>區間總營收</span>
                <Wallet className="w-4 h-4 text-indigo-500" />
              </div>
              <p className="text-2xl font-extrabold text-slate-900">
                NT$ {(analytics?.kpi.totalRevenue ?? 0).toLocaleString()}
              </p>
            </div>

            <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
              <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
                <span>已結帳訂單數</span>
                <ShoppingBag className="w-4 h-4 text-orange-500" />
              </div>
              <p className="text-2xl font-extrabold text-slate-900">
                {analytics?.kpi.paidOrderCount ?? 0} 筆
              </p>
            </div>

            <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
              <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
                <span>平均客單價（AOV）</span>
                <TrendingUp className="w-4 h-4 text-emerald-500" />
              </div>
              <p className="text-2xl font-extrabold text-slate-900">
                NT$ {analytics?.kpi.avgOrderValue ?? 0}
              </p>
            </div>

            <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
              <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
                <span>累計售出餐點</span>
                <UtensilsCrossed className="w-4 h-4 text-sky-500" />
              </div>
              <p className="text-2xl font-extrabold text-slate-900">
                {analytics?.kpi.totalItemsSold ?? 0} 份
              </p>
            </div>
          </div>

          {/* 圖表列：每日營收趨勢 + 尖峰時段分布 */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <section className="lg:col-span-7 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">每日營收趨勢</h2>
                <p className="text-xs text-slate-500">依據已結帳付款紀錄統計</p>
              </div>
              {!analytics || analytics.dailyRevenue.length === 0 ? (
                <div className="h-64 flex items-center justify-center text-sm text-slate-400">
                  此區間尚無結帳紀錄，請先透過 POS 完成結帳或匯入測試歷史資料
                </div>
              ) : (
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={analytics.dailyRevenue}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="date" tick={{ fontSize: 12 }} />
                      <YAxis tick={{ fontSize: 12 }} />
                      <Tooltip
                        formatter={(value) => [`NT$ ${Number(value || 0).toLocaleString()}`, '營收']}
                      />
                      <Area
                        type="monotone"
                        dataKey="revenue"
                        stroke="#4f46e5"
                        fill="#e0e7ff"
                        strokeWidth={2.5}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </section>

            <section className="lg:col-span-5 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">尖峰時段訂單分布</h2>
                <p className="text-xs text-slate-500">輔助安排內外場排班與備料</p>
              </div>
              {!analytics || analytics.hourlyDistribution.length === 0 ? (
                <div className="h-64 flex items-center justify-center text-sm text-slate-400">
                  尚無時段資料
                </div>
              ) : (
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={analytics.hourlyDistribution}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="hour" tick={{ fontSize: 12 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
                      <Tooltip formatter={(value) => [`${Number(value || 0)} 筆`, '訂單數']} />
                      <Bar dataKey="orderCount" fill="#f97316" radius={[8, 8, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </section>
          </div>

          {/* 排行與付款方式佔比 */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <section className="lg:col-span-7 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">熱銷品項排行 Top 8</h2>
                <p className="text-xs text-slate-500">以歷史價格快照計算實際銷售貢獻</p>
              </div>
              {!analytics || analytics.topItems.length === 0 ? (
                <p className="text-sm text-slate-400 py-8 text-center">尚無熱銷排行資料</p>
              ) : (
                <div className="space-y-3">
                  {analytics.topItems.map((item, idx) => (
                    <div key={item.name} className="space-y-1">
                      <div className="flex items-center justify-between text-sm">
                        <span className="font-semibold text-slate-800">
                          <span className="inline-block w-5 text-indigo-600 font-bold">
                            #{idx + 1}
                          </span>
                          {item.name}
                        </span>
                        <span className="text-xs text-slate-500">
                          售出 <strong className="text-slate-900">{item.totalQty}</strong> 份・NT${' '}
                          {item.totalRevenue.toLocaleString()}
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                        <div
                          className="h-full bg-indigo-500 rounded-full"
                          style={{ width: `${Math.round((item.totalQty / maxTopQty) * 100)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="lg:col-span-5 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">付款方式佔比</h2>
                <p className="text-xs text-slate-500">現金、刷卡與電子支付結構分析</p>
              </div>
              {!analytics || analytics.paymentMethods.length === 0 ? (
                <p className="text-sm text-slate-400 py-8 text-center">尚無付款統計資料</p>
              ) : (
                <div className="space-y-4">
                  {analytics.paymentMethods.map((pm) => {
                    const pct = Math.round((pm.totalAmount / totalPayAmount) * 100);
                    return (
                      <div key={pm.method} className="space-y-1.5">
                        <div className="flex justify-between text-sm">
                          <span className="font-semibold text-slate-800">
                            {PAYMENT_LABELS[pm.method] || pm.method}（{pm.count} 筆）
                          </span>
                          <span className="font-bold text-slate-900">
                            NT$ {pm.totalAmount.toLocaleString()} ({pct}%)
                          </span>
                        </div>
                        <div className="h-2.5 rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className="h-full bg-emerald-500 rounded-full"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </main>
      )}

      {/* 分頁二：菜單與庫存管理 */}
      {activeTab === 'MENU' && (
        <main className="flex-1 p-6 max-w-7xl w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* 左側：新增餐點表單 */}
          <section className="lg:col-span-4">
            <form
              onSubmit={handleAddMenuItem}
              className="bg-white rounded-3xl border border-slate-200 p-6 space-y-4"
            >
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Plus className="w-4 h-4 text-indigo-600" />
                新增餐點品項
              </h2>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">分類</label>
                <select
                  value={newCategoryId}
                  onChange={(e) => setNewCategoryId(Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white"
                >
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">餐點名稱</label>
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="例如：松露野菇燉飯"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    售價（NT$）
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={newPrice}
                    onChange={(e) => setNewPrice(e.target.value)}
                    placeholder="240"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    限量庫存（留空不限）
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={newStock}
                    onChange={(e) => setNewStock(e.target.value)}
                    placeholder="不限量"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">簡介（選填）</label>
                <textarea
                  rows={2}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="食材與風味描述..."
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
                />
              </div>

              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-sm transition"
              >
                上架新餐點
              </button>
            </form>
          </section>

          {/* 右側：現有菜單管理列表 */}
          <section className="lg:col-span-8 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
            <div>
              <h2 className="text-base font-bold text-slate-900">餐點上下架與庫存調整</h2>
              <p className="text-xs text-slate-500">
                調整價格僅影響新訂單，歷史訂單已保留單價快照不失真
              </p>
            </div>

            <div className="divide-y divide-slate-100">
              {menuItems.map((item) => (
                <div
                  key={item.id}
                  className="py-3.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-800">{item.name}</span>
                      <span
                        className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                          item.is_available === 1
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-slate-200 text-slate-500'
                        }`}
                      >
                        {item.is_available === 1 ? '供應中' : '已停售'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      售價 NT$ {Number(item.price)}・庫存：
                      {item.stock === null ? '不限量' : `${item.stock} 份`}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => {
                        const input = window.prompt(
                          `設定「${item.name}」的新售價（NT$）`,
                          String(Number(item.price))
                        );
                        if (input !== null && input.trim() !== '') {
                          handleUpdateMenuItem(item.id, { price: Number(input) });
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700"
                    >
                      改價
                    </button>

                    <button
                      onClick={() => {
                        const input = window.prompt(
                          `設定「${item.name}」的剩餘庫存（留空代表不限量）`,
                          item.stock === null ? '' : String(item.stock)
                        );
                        if (input !== null) {
                          handleUpdateMenuItem(item.id, {
                            stock: input.trim() === '' ? null : Number(input),
                          });
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700"
                    >
                      補貨/限量
                    </button>

                    <button
                      onClick={() =>
                        handleUpdateMenuItem(item.id, {
                          isAvailable: item.is_available !== 1,
                        })
                      }
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition ${
                        item.is_available === 1
                          ? 'bg-rose-50 hover:bg-rose-100 text-rose-600'
                          : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700'
                      }`}
                    >
                      {item.is_available === 1 ? '下架停售' : '重新上架'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </main>
      )}
    </div>
  );
}