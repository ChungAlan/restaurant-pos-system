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
import type { AnalyticsData } from './SalesReport';

type ChartProps =
  | { type: 'daily'; data: AnalyticsData['dailyRevenue'] }
  | { type: 'hourly'; data: AnalyticsData['hourlyDistribution'] };

// 以台灣慣用格式顯示金額與千分位。
const money = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 });

/** 依 type 將 data 畫成每日營收或分時訂單圖，並格式化座標及提示。 */
export default function SalesChart({ type, data }: ChartProps) {
  return (
    <div className="h-64">
      <ResponsiveContainer width="100%" height="100%">
        {type === 'daily' ? (
          <AreaChart data={data}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="date" tickFormatter={/* 日期刻度只顯示月日 */ (date: string) => date.slice(5)} tick={{ fontSize: 12 }} minTickGap={16} />
            <YAxis tick={{ fontSize: 12 }} />
            <Tooltip formatter={/* 提示每日營收金額 */ (value) => [`NT$ ${money.format(Number(value || 0))}`, '營收']} />
            <Area type="linear" dataKey="revenue" stroke="#4f46e5" fill="#e0e7ff" strokeWidth={2.5} />
          </AreaChart>
        ) : (
          <BarChart data={data}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="hour" tick={{ fontSize: 12 }} minTickGap={12} />
            <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
            <Tooltip formatter={/* 提示該時段訂單數 */ (value) => [`${Number(value || 0)} 筆`, '訂單數']} />
            <Bar dataKey="orderCount" fill="#f97316" radius={[8, 8, 0, 0]} />
          </BarChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}
