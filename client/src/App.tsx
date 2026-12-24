import { useEffect, useState } from 'react';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import axios from 'axios';
import CustomerOrderPage from './pages/customer/CustomerOrderPage';
import KitchenKdsPage from './pages/kitchen/KitchenKdsPage';
import PosCashierPage from './pages/pos/PosCashierPage';
import type { PosTable } from './types';

function HomeLauncher() {
  const [tables, setTables] = useState<PosTable[]>([]);

  useEffect(() => {
    let cancelled = false;
    async function loadTables() {
      try {
        const res = await axios.get<{ tables: PosTable[] }>('/api/pos/tables');
        if (!cancelled) setTables(res.data.tables || []);
      } catch (err) {
        console.error('Failed to load table links:', err);
      }
    }
    loadTables();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6">
      <div className="max-w-lg w-full bg-white rounded-3xl shadow-sm border border-slate-200 p-8 space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">餐廳即時點餐與 POS 系統</h1>
          <p className="text-sm text-slate-500 mt-1">
            選擇角色入口進行測試（自動帶入各桌最新有效 QR Code Token）
          </p>
        </div>

        <div className="space-y-3">
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
            顧客掃碼點餐入口
          </p>
          <div className="grid grid-cols-2 gap-3">
            {tables.map((t) => (
              <Link
                key={t.id}
                to={`/order/${t.table_code}?token=${t.session_token}`}
                className="p-4 rounded-2xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-center transition"
              >
                <p className="font-bold text-orange-700">{t.table_code} 桌點餐頁</p>
                <p className="text-xs text-orange-600/80 mt-0.5">
                  {t.status === 'AVAILABLE'
                    ? '空桌・模擬掃碼'
                    : t.status === 'OCCUPIED'
                      ? `用餐中・未結 NT$ ${t.unpaid_total}`
                      : '待清桌'}
                </p>
              </Link>
            ))}
          </div>
        </div>

        <div className="space-y-2 pt-2 border-t border-slate-100">
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
            店內營運端入口
          </p>
          <div className="grid grid-cols-3 gap-2 text-center text-sm font-semibold">
            <Link
              to="/kitchen"
              className="p-3 rounded-xl bg-slate-900 text-white hover:bg-slate-800 transition"
            >
              廚房 KDS
            </Link>
            <Link
              to="/pos"
              className="p-3 rounded-xl bg-orange-500 text-white hover:bg-orange-600 transition"
            >
              外場收銀 POS
            </Link>
            <Link
              to="/admin"
              className="p-3 rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 transition"
            >
              老闆後台（待做）
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

function PlaceholderPage({ title }: { title: string }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-4 bg-slate-50">
      <h1 className="text-xl font-bold text-slate-800">{title}（下階段實作）</h1>
      <Link to="/" className="text-sm text-orange-600 underline">
        返回入口首頁
      </Link>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<HomeLauncher />} />
        <Route path="/order/:tableCode" element={<CustomerOrderPage />} />
        <Route path="/kitchen" element={<KitchenKdsPage />} />
        <Route path="/pos" element={<PosCashierPage />} />
        <Route path="/admin" element={<PlaceholderPage title="老闆營運報表後台" />} />
      </Routes>
    </BrowserRouter>
  );
}