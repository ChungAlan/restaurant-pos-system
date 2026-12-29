import { lazy } from 'react';
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom';
import LoadBoundary from './components/LoadBoundary';

// 進入員工頁才載入登入與權限檢查。
const StaffGate = lazy(() => import('./components/StaffGate'));
// 顧客掃碼後載入的手機點餐頁。
const CustomerOrderPage = lazy(() => import('./pages/customer/CustomerOrderPage'));
// 通過內場驗證後載入的廚房看板。
const KitchenKdsPage = lazy(() => import('./pages/kitchen/KitchenKdsPage'));
// 收銀員驗證後才下載的外場工作台。
const PosCashierPage = lazy(() => import('./pages/pos/PosCashierPage'));
// 老闆專用的營運與管理頁。
const AdminDashboardPage = lazy(() => import('./pages/admin/AdminDashboardPage'));
// 整合三個工作台的展示外框。
const LiveSplitDemoPage = lazy(() => import('./pages/demo/LiveSplitDemoPage'));

/** 顯示各角色的入口，讓使用者選擇工作台或開啟三端展示。 */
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

/** 依目前網址掛載頁面，切換路徑時重設載入錯誤狀態。 */
function AppRoutes() {
  const { pathname } = useLocation(); // 目前的路由路徑，用來區分各頁的載入邊界。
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

/** 提供整個應用程式共用的瀏覽器路由。 */
export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
