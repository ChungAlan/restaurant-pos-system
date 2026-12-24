import { lazy } from 'react';
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom';
import LoadBoundary from './components/LoadBoundary';

const StaffGate = lazy(() => import('./components/StaffGate'));
const CustomerOrderPage = lazy(() => import('./pages/customer/CustomerOrderPage'));
const KitchenKdsPage = lazy(() => import('./pages/kitchen/KitchenKdsPage'));
const PosCashierPage = lazy(() => import('./pages/pos/PosCashierPage'));
const AdminDashboardPage = lazy(() => import('./pages/admin/AdminDashboardPage'));
const LiveSplitDemoPage = lazy(() => import('./pages/demo/LiveSplitDemoPage'));

function HomeLauncher() {
  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6">
      <div className="max-w-lg w-full bg-white rounded-3xl shadow-sm border border-slate-200 p-8 space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">餐廳即時點餐與 POS 系統</h1>
          <p className="text-sm text-slate-500 mt-1">
            整合顧客 QR 點餐、廚房 KDS、外場收銀 POS 與老闆營運分析
          </p>
        </div>

        {/* 面試展示推薦入口 */}
        <Link
          to="/demo"
          className="block w-full p-4 rounded-2xl bg-gradient-to-r from-indigo-600 to-orange-500 hover:opacity-95 text-white text-center shadow-md transition"
        >
          <p className="font-extrabold text-base">開啟「單頁三端即時分屏 Demo」</p>
          <p className="text-xs text-white/85 mt-0.5">
            先登入外場，再於分屏登入廚房，實際操作點餐與結帳
          </p>
        </Link>

        <div className="space-y-2 rounded-2xl bg-orange-50 p-4">
          <h2 className="font-bold text-orange-900">顧客點餐</h2>
          <p className="text-sm text-orange-800">
            請掃描桌上的 QR Code。示範時可先登入外場收銀，再選桌開啟點餐頁。
          </p>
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
              className="p-3 rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 transition"
            >
              老闆營運後台
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

function AppRoutes() {
  const { pathname } = useLocation();
  // 整個工作台就緒才掛載 Socket，確保各頁能收到第一次連線事件。
  return (
    <LoadBoundary key={pathname} label="頁面" className="min-h-screen bg-slate-100">
      <Routes>
        <Route path="/" element={<HomeLauncher />} />
        <Route path="/demo" element={<StaffGate role="CASHIER" demo><LiveSplitDemoPage /></StaffGate>} />
        <Route path="/order/:tableCode" element={<CustomerOrderPage />} />
        <Route path="/kitchen" element={<StaffGate role="KITCHEN"><KitchenKdsPage /></StaffGate>} />
        <Route path="/pos" element={<StaffGate role="CASHIER"><PosCashierPage /></StaffGate>} />
        <Route path="/admin" element={<StaffGate role="ADMIN"><AdminDashboardPage /></StaffGate>} />
      </Routes>
    </LoadBoundary>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
