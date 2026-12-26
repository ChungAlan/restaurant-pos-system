import { lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import SalesReport, { type AnalyticsData } from './SalesReport';
import {
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  Download,
  LogOut,
  RefreshCw,
} from 'lucide-react';
import type { MenuData } from '../../types';
import LoadBoundary from '../../components/LoadBoundary';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';

const MenuManager = lazy(() => import('./MenuManager'));
const StaffPanel = lazy(() => import('./StaffPanel'));
const InventoryPanel = lazy(() => import('./InventoryPanel'));
const OperationsPanel = lazy(() => import('./OperationsPanel'));

const sections = {
  ANALYTICS: '營運報表', OPERATIONS: '進階分析', MENU: '菜單與庫存', INVENTORY: '食材與配方', STAFF: '員工與紀錄',
};

export default function AdminDashboardPage() {
  const { api, socket, user, logout } = useStaff();

  // 後台分頁與資料
  const [activeTab, setActiveTab] = useState<keyof typeof sections>('ANALYTICS');
  const [refreshId, setRefreshId] = useState(0);
  const [days, setDays] = useState<7 | 30 | 90>(7);
  const [report, setReport] = useState<AnalyticsData | null>(null);
  const [reportFailed, setReportFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const analytics = report?.days === days ? report : null;
  const [menu, setMenu] = useState<MenuData | null>(null);
  const [loadingData, setLoadingData] = useState(false);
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
      const { data } = await api.get<MenuData>('/api/admin/menu', {
        signal,
      });
      if (!signal.aborted) {
        setMenu(data);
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
    setRefreshId(id => id + 1);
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

        <div className="flex flex-wrap items-center gap-2.5">
          {/* 分頁切換 */}
          <nav aria-label="營運管理" className="bg-slate-100 p-1 rounded-xl flex flex-wrap gap-1">
            {(Object.keys(sections) as (keyof typeof sections)[]).map(tab => (
              <button key={tab} aria-pressed={activeTab === tab} onClick={() => setActiveTab(tab)}
                className="px-3.5 py-2 rounded-lg text-sm font-bold transition text-slate-600 aria-pressed:bg-white aria-pressed:text-indigo-600 aria-pressed:shadow-xs">
                {sections[tab]}{tab === 'MENU' && ` (${menu?.items.length ?? 0})`}
              </button>
            ))}
          </nav>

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

      {activeTab === 'OPERATIONS' && (
        <LoadBoundary label="進階分析" className="p-8">
          <OperationsPanel refreshId={refreshId} />
        </LoadBoundary>
      )}
      {activeTab === 'INVENTORY' && (
        <LoadBoundary label="食材與配方" className="p-8">
          <InventoryPanel refreshId={refreshId} />
        </LoadBoundary>
      )}
      {activeTab === 'STAFF' && (
        <LoadBoundary label="員工與紀錄" className="p-8">
          <StaffPanel refreshId={refreshId} />
        </LoadBoundary>
      )}
      {activeTab === 'MENU' && (
        <LoadBoundary label="菜單管理" className="p-12">
          {menu ? <MenuManager menu={menu} refresh={refreshMenu} toast={showToast} /> : (
            <p className="p-12 text-center text-slate-600">正在讀取菜單，若無法載入請按刷新。</p>
          )}
        </LoadBoundary>
      )}
    </div>
  );
}
