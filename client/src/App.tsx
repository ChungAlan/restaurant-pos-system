import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import CustomerOrderPage from './pages/customer/CustomerOrderPage';
import KitchenKdsPage from './pages/kitchen/KitchenKdsPage';

function HomeLauncher() {
  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6">
      <div className="max-w-lg w-full bg-white rounded-3xl shadow-sm border border-slate-200 p-8 space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">餐廳即時點餐與 POS 系統</h1>
          <p className="text-sm text-slate-500 mt-1">
            選擇角色入口進行測試（模擬掃描桌位 QR Code 或開啟店內看板）
          </p>
        </div>

        <div className="space-y-3">
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
            顧客掃碼點餐入口
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Link
              to="/order/A1?token=token-a1-init"
              className="p-4 rounded-2xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-center transition"
            >
              <p className="font-bold text-orange-700">A1 桌點餐頁</p>
              <p className="text-xs text-orange-600/80 mt-0.5">模擬顧客掃碼</p>
            </Link>
            <Link
              to="/order/A2?token=token-a2-init"
              className="p-4 rounded-2xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-center transition"
            >
              <p className="font-bold text-orange-700">A2 桌點餐頁</p>
              <p className="text-xs text-orange-600/80 mt-0.5">模擬顧客掃碼</p>
            </Link>
          </div>
        </div>

        <div className="space-y-2 pt-2 border-t border-slate-100">
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
            店內營運端（待開發）
          </p>
          <div className="grid grid-cols-3 gap-2 text-center text-sm">
            <Link to="/kitchen" className="p-3 rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200">
              廚房 KDS
            </Link>
            <Link to="/pos" className="p-3 rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200">
              外場收銀
            </Link>
            <Link to="/admin" className="p-3 rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200">
              老闆後台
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
        <Route path="/pos" element={<PlaceholderPage title="外場收銀 POS" />} />
        <Route path="/admin" element={<PlaceholderPage title="老闆營運報表後台" />} />
      </Routes>
    </BrowserRouter>
  );
}