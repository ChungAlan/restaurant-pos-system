import { lazy } from 'react';
import { ShoppingBag, TrendingUp, UtensilsCrossed, Wallet } from 'lucide-react';
import LoadBoundary from '../../components/LoadBoundary';

// 需要繪圖時才下載的圖表元件。
const SalesChart = lazy(() => import('./SalesChart'));

export interface AnalyticsData {
  modifierRevenue: number;
  snapshot: string;
  period: { startDate: string; endDate: string; asOf: string; timeZone: string };
  reconciliation: { mismatchCount: number; itemDifference: number };
  days: number;
  kpi: {
    totalRevenue: number;
    paidOrderCount: number;
    avgOrderValue: number;
    totalItemsSold: number;
  };
  cashiers: Array<{
    id: number | null;
    username: string | null;
    displayName: string | null;
    orderCount: number;
    revenue: number;
  }>;
  dailyRevenue: Array<{ date: string; revenue: number; orderCount: number }>;
  topItems: Array<{ menuItemId: number; name: string; totalQty: number; totalRevenue: number }>;
  hourlyDistribution: Array<{ hour: string; orderCount: number; revenue: number }>;
  paymentMethods: Array<{
    method: 'CASH' | 'CARD' | 'LINE_PAY';
    count: number;
    totalAmount: number;
    percent: number;
  }>;
}

// 報表付款代碼的顯示名稱。
const PAYMENT_LABELS: Record<'CASH' | 'CARD' | 'LINE_PAY', string> = {
  CASH: '現金',
  CARD: '信用卡',
  LINE_PAY: 'LINE Pay',
};

const money = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 }); // 報表金額的共用數字格式。

/** 用 label 說明 rows 的統計維度，提供可展開的圖表數據。 */
function ChartDetails({ rows, label }: {
  rows: Array<{ date?: string; hour?: string; revenue: number; orderCount: number }>;
  label: string;
}) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-semibold text-indigo-700">查看{label}明細</summary>
      <div className="mt-2 max-h-56 overflow-y-auto">
        <table aria-label={`${label}明細`} className="w-full text-slate-700 tabular-nums">
          <thead className="sticky top-0 bg-slate-50 text-slate-500">
            <tr>
              <th className="py-2 text-left">{label}</th>
              <th className="text-right">訂單數</th>
              <th className="text-right">營收</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(/* 以日期或小時列出筆數和金額 */ ({ date, hour, orderCount, revenue }) => (
              <tr key={date ?? hour} className="border-t border-slate-100">
                <td className="py-1.5">{date ?? hour}</td>
                <td className="text-right">{orderCount} 筆</td>
                <td className="text-right">NT$ {money.format(revenue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** 從 analytics 快照呈現營收、付款分布、排行與收銀對帳。 */
export default function SalesReport({ analytics }: { analytics: AnalyticsData }) {
  const { period, reconciliation, kpi } = analytics; // 區間、對帳結果與關鍵指標取自同一次查詢。
  const maxTopQty = analytics.topItems[0]?.totalQty || 1; // 銷量最高的份數，作為排行長條的比例尺。

  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm text-slate-600">
        <span className="font-semibold text-slate-800">{period.startDate} 至 {period.endDate}（含今天）</span>
        <span>依台灣結帳時間統計，更新至 {period.asOf}</span>
      </div>
      {reconciliation.mismatchCount > 0 && (
        <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          有 {reconciliation.mismatchCount} 筆訂單的結帳金額、實收扣除找零或餐點小計不一致。
          應付金額減餐點小計共 NT$ {money.format(reconciliation.itemDifference)}。請匯出 CSV 核對。
        </p>
      )}

      {/* 4 張 KPI 卡片 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
            <span>區間總營收</span>
            <Wallet className="w-4 h-4 text-indigo-500" />
          </div>
          <p className="text-2xl font-extrabold text-slate-900">
            NT$ {money.format(kpi.totalRevenue)}
          </p>
          <p className="text-xs font-medium text-indigo-700">含客製加價 NT$ {money.format(analytics.modifierRevenue)}</p>
        </div>

        <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
            <span>已結帳訂單數</span>
            <ShoppingBag className="w-4 h-4 text-orange-500" />
          </div>
          <p className="text-2xl font-extrabold text-slate-900">
            {kpi.paidOrderCount} 筆
          </p>
        </div>

        <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
            <span>平均每筆訂單金額</span>
            <TrendingUp className="w-4 h-4 text-emerald-500" />
          </div>
          <p className="text-2xl font-extrabold text-slate-900">
            NT$ {money.format(kpi.avgOrderValue)}
          </p>
        </div>

        <div className="bg-white rounded-3xl border border-slate-200 p-5 space-y-2">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold">
            <span>累計售出餐點</span>
            <UtensilsCrossed className="w-4 h-4 text-sky-500" />
          </div>
          <p className="text-2xl font-extrabold text-slate-900">
            {kpi.totalItemsSold} 份
          </p>
        </div>
      </div>

      {/* 圖表列：每日營收趨勢 + 結帳時段分布 */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">每日營收趨勢</h2>
            <p className="text-xs text-slate-500">加總已結帳訂單的應付金額，無結帳日以 0 顯示</p>
          </div>
          {kpi.paidOrderCount === 0 ? (
            <div className="h-64 flex items-center justify-center text-sm text-slate-400">
              此區間尚無結帳紀錄，請先透過 POS 完成結帳或匯入測試歷史資料
            </div>
          ) : (
            <LoadBoundary label="每日營收圖" className="h-64">
              <SalesChart type="daily" data={analytics.dailyRevenue} />
            </LoadBoundary>
          )}
          <ChartDetails rows={analytics.dailyRevenue} label="每日" />
        </section>

        <section className="lg:col-span-5 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">結帳時段分布</h2>
            <p className="text-xs text-slate-500">依結帳小時加總訂單筆數，合併結帳逐單計入</p>
          </div>
          {kpi.paidOrderCount === 0 ? (
            <div className="h-64 flex items-center justify-center text-sm text-slate-400">
              尚無時段資料
            </div>
          ) : (
            <LoadBoundary label="結帳時段圖" className="h-64">
              <SalesChart type="hourly" data={analytics.hourlyDistribution} />
            </LoadBoundary>
          )}
          <ChartDetails rows={analytics.hourlyDistribution} label="時段" />
        </section>
      </div>

      {/* 排行與付款方式佔比 */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 bg-white rounded-3xl border border-slate-200 p-6 space-y-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">熱銷品項排行 Top 8</h2>
            <p className="text-xs text-slate-500">依售出份數排序，金額採用點餐當時的單價</p>
          </div>
          {analytics.topItems.length === 0 ? (
            <p className="text-sm text-slate-400 py-8 text-center">尚無熱銷排行資料</p>
          ) : (
            <div className="space-y-3">
              {analytics.topItems.map(/* 依銷量順序顯示名次 */ (item, idx) => (
                <div key={item.menuItemId} className="space-y-1">
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-semibold text-slate-800">
                      <span className="inline-block w-5 text-indigo-600 font-bold">
                        #{idx + 1}
                      </span>
                      {item.name}
                    </span>
                    <span className="text-xs text-slate-500">
                      售出 <strong className="text-slate-900">{item.totalQty}</strong> 份・NT${' '}
                      {money.format(item.totalRevenue)}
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
            <p className="text-xs text-slate-500">依各付款方式的營收占比計算</p>
          </div>
          {analytics.paymentMethods.length === 0 ? (
            <p className="text-sm text-slate-400 py-8 text-center">尚無付款統計資料</p>
          ) : (
            <div className="space-y-4">
              {analytics.paymentMethods.map(/* 顯示各付款方式的實收比例 */ (pm) => {
                const pct = pm.percent; // 後端依營收分攤的付款占比，單位為百分比。
                return (
                  <div key={pm.method} className="space-y-1.5">
                    <div className="flex justify-between text-sm">
                      <span className="font-semibold text-slate-800">
                        {PAYMENT_LABELS[pm.method] || pm.method}（{pm.count} 筆）
                      </span>
                      <span className="font-bold text-slate-900">
                        NT$ {money.format(pm.totalAmount)} ({pct}%)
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

      <section className="rounded-3xl border border-slate-200 bg-white p-6">
        <h2 className="font-bold text-slate-900">收銀人員紀錄</h2>
        <p className="mt-1 text-xs text-slate-500">依付款時間統計，合併結帳按訂單筆數計算。逐筆紀錄可匯出 CSV。</p>
        {analytics.cashiers.length ? (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm text-slate-700 whitespace-nowrap">
              <thead>
                <tr className="text-slate-500">
                  <th className="py-2 pr-4 text-left">收銀人員</th>
                  <th className="py-2 pr-4 text-left">帳號</th>
                  <th className="py-2 pr-4 text-right">已結帳訂單</th>
                  <th className="py-2 text-right">營收</th>
                </tr>
              </thead>
              <tbody>
                {analytics.cashiers.map(/* 逐位收銀員列出結帳小計 */ (row) => (
                  <tr key={row.id ?? 'legacy'} className="border-t border-slate-100">
                    <td className="py-3 pr-4 font-medium">{row.displayName ?? '未記錄'}</td>
                    <td className="py-3 pr-4">{row.username ?? '—'}</td>
                    <td className="py-3 pr-4 text-right">{row.orderCount} 筆</td>
                    <td className="py-3 text-right font-semibold">NT$ {money.format(row.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="py-6 text-sm text-slate-400 text-center">此期間尚無收銀紀錄</p>
        )}
      </section>
    </>
  );
}
