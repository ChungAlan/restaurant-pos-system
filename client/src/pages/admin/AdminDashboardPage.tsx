import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import SalesReport, { type AnalyticsData } from './SalesReport';
import {
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  Download,
  LogOut,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type { Category, MenuItem } from '../../types';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';

export default function AdminDashboardPage() {
  const { api, socket, user, logout } = useStaff();

  // 後台分頁與資料
  const [activeTab, setActiveTab] = useState<'ANALYTICS' | 'MENU'>('ANALYTICS');
  const [days, setDays] = useState<7 | 30 | 90>(7);
  const [report, setReport] = useState<AnalyticsData | null>(null);
  const [reportFailed, setReportFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const analytics = report?.days === days ? report : null;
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

  const beginMenuRequest = useLatestRequest();
  const refreshMenu = useCallback(async () => {
    const signal = beginMenuRequest();
    try {
      const { data } = await api.get<{ categories: Category[]; items: MenuItem[] }>('/api/admin/menu', {
        signal,
      });
      if (!signal.aborted) {
        setMenuItems(data.items);
        setCategories(data.categories);
        const [first] = data.categories;
        if (first) {
          setNewCategoryId((current) => data.categories.some((c) => c.id === current) ? current : first.id);
        }
      }
    } catch {
      if (!signal.aborted) {
        showToast('菜單更新失敗，請重新整理再調整庫存');
      }
    }
  }, [api, showToast, beginMenuRequest]);

  useEffect(() => {
    socket.on('menu_updated', refreshMenu);
    socket.on('connect', refreshMenu);
    return () => {
      socket.off('connect', refreshMenu);
      socket.off('menu_updated', refreshMenu);
    };
  }, [refreshMenu, socket]);

  const beginReport = useLatestRequest();
  const refreshReport = useCallback(async (manual = false) => {
    const signal = beginReport();
    try {
      const { data } = await api.get<AnalyticsData>('/api/admin/analytics', { signal, params: { days } });
      if (!signal.aborted) {
        setReport(data);
        setReportFailed(false);
        if (manual) {
          showToast('報表已更新');
        }
      }
    } catch {
      if (!signal.aborted) {
        setReportFailed(true);
        showToast('報表讀取失敗，請重新整理');
      }
    }
  }, [api, days, beginReport, showToast]);

  useEffect(() => {
    async function load() {
      await refreshReport();
    }
    void load();
    socket.on('connect', load);
    socket.on('report_updated', load);
    return () => {
      socket.off('connect', load);
      socket.off('report_updated', load);
    };
  }, [refreshReport, socket]);

  useEffect(() => {
    async function load() {
      await refreshMenu();
    }
    void load();
  }, [refreshMenu]);

  useEffect(() => {
    if (!analytics || reportFailed) {
      return;
    }
    // 由伺服器回傳的台灣時間推算下個午夜，避免裝置時區影響區間切換。
    const { endDate, asOf } = analytics.period;
    const midnight = Date.parse(endDate + 'T00:00:00+08:00') + 86400000;
    const now = Date.parse(asOf.replace(' ', 'T') + '+08:00');
    const timer = setTimeout(() => void refreshReport(), midnight - now + 1000);
    return () => clearTimeout(timer);
  }, [analytics, refreshReport, reportFailed]);

  const handleManualRefresh = async () => {
    setLoadingData(true);
    try {
      await Promise.all([refreshReport(true), refreshMenu()]);
    } finally {
      setLoadingData(false);
    }
  };

  const handleExportCsv = async () => {
    if (!analytics || reportFailed || exporting) {
      return;
    }
    setExporting(true);
    try {
      const res = await api.get('/api/admin/analytics/export', {
        params: { days, snapshot: analytics.snapshot },
        responseType: 'blob',
      });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = `restaurant-revenue-${analytics.period.startDate}_${analytics.period.endDate}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => window.URL.revokeObjectURL(url), 1000);
      showToast('CSV 報表已下載');
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 409) {
        showToast('結帳資料已變更，請核對更新後的報表再匯出');
        await refreshReport();
      } else {
        showToast('匯出 CSV 失敗，請稍後重試');
      }
    } finally {
      setExporting(false);
    }
  };

  const handleAddMenuItem = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post(
        '/api/admin/menu',
        {
          categoryId: newCategoryId,
          name: newName,
          price: Number(newPrice),
          stock: newStock.trim() === '' ? null : Number(newStock),
          description: newDesc,
        }
      );
      setNewName('');
      setNewPrice('');
      setNewStock('');
      setNewDesc('');
      showToast('新增餐點成功，顧客點餐頁將同步顯示');
      await refreshMenu();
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
    patch: { price?: number; stock?: number | null; expectedStock?: number | null; isAvailable?: boolean }
  ) => {
    try {
      await api.patch(`/api/admin/menu/${itemId}`, patch);
      showToast('餐點設定已更新');
      await refreshMenu();
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.data?.message) {
        showToast(err.response.data.message);
      } else {
        showToast('更新失敗');
      }
      await refreshMenu();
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
          <BarChart3 className="w-7 h-7 text-indigo-600" />
          <div>
            <h1 className="text-xl font-bold text-slate-900">老闆營運分析與菜單後台</h1>
            <p className="text-xs text-slate-500">
              {user.displayName}（{user.username}）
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
            onClick={logout}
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
                  aria-pressed={days === d}
                  disabled={exporting}
                  onClick={() => {
                    if (days !== d) {
                      setReportFailed(false);
                      setReport(null);
                      setDays(d);
                    }
                  }}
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
              disabled={!analytics || reportFailed || loadingData || exporting}
              className="disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition"
            >
              <Download className="w-4 h-4" />
              {exporting ? '匯出中…' : '匯出營收明細 CSV（Excel 相容）'}
            </button>
          </div>

          {reportFailed && (
            <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
              報表暫時無法更新。{analytics ? '下方保留上次查詢結果。' : ''}請按「刷新」重試。
            </p>
          )}
          {analytics ? (
            <SalesReport analytics={analytics} />
          ) : !reportFailed && (
            <p role="status" className="text-center text-slate-500 py-12">正在讀取近 {days} 天的營運報表…</p>
          )}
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
                          const price = Number(input);
                          if (!Number.isFinite(price) || price < 0) {
                            showToast('請輸入有效的售價');
                            return;
                          }
                          handleUpdateMenuItem(item.id, { price });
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
                          const stock = input.trim() === '' ? null : Number(input);
                          if (stock !== null && (!Number.isSafeInteger(stock) || stock < 0)) {
                            showToast('庫存必須是非負整數');
                            return;
                          }
                          handleUpdateMenuItem(item.id, { stock, expectedStock: item.stock });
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
