import { useEffect, useState } from 'react';
import { stationLabels } from '../../lib/menu';
import type { Station } from '../../types';
import { useAdminData } from './useAdminData';

interface Performance {
  station: Station;
  lines: number;
  portions: number;
  waitingSeconds: number | null;
  prepSeconds: number | null;
  deliverySeconds: number | null;
}

interface Report {
  days: number;
  period: { start: string; asOf: string; previousStart: string; previousEnd: string };
  sales: {
    gross: number; discounts: number; refunds: number; net: number; orders: number;
    previous: number; growth: number | null;
  };
  visits: { count: number; known: number; guests: number; perGuest: number | null };
  cost: { covered: number; revenue: number; total: number | null; profit: number | null; margin: number | null };
  service: { calls: number; accepted: number; completed: number; responseSeconds: number | null; resolutionSeconds: number | null };
  orders: { placed: number; cancelled: number };
  stations: Performance[];
}

/**
 * 顯示台幣金額，無資料時保留缺值。
 * @param value 元為單位的金額或 null
 */
const cash = (value: number | null) => value == null ? '—' : 'NT$ ' + value.toLocaleString('zh-TW');
/**
 * 將統計時間格式化並區分零秒與沒有紀錄。
 * @param value 平均耗時秒數或 null
 */
const duration = (value: number | null) => value == null ? '—' : value + ' 秒';
// 分析卡片的共用版面。
const box = 'rounded-2xl border border-slate-200 bg-white p-5 space-y-3 min-w-0';
// 計時欄位、顯示名稱與圖例顏色，圖表與匯出沿用此順序。
const phases = [
  ['waitingSeconds', '等候接單', 'bg-sky-500'], ['prepSeconds', '製作', 'bg-indigo-600'], ['deliverySeconds', '待送餐', 'bg-amber-500'],
] as const;

/**
 * 以 period、days 標示區間，將 sales、visits、cost、orders、service 和 stations 的同一份畫面快照匯出 CSV。
 * 直接匯出畫面這次查詢的摘要與各站數字，缺值留空。欄位只含固定標籤、時間和數字。
 */
function exportSummary({ period, days, sales, visits, cost, orders, service, stations }: Report) {
  // 營運指標及工作站明細，缺值在 CSV 留空。
  const rows = [
    ['指標', '數值'], ['分析天數', days], ['起始日', period.start], ['截至', period.asOf],
    ['比較起始日', period.previousStart], ['比較截止', period.previousEnd],
    ['折抵前銷售額', sales.gross], ['折抵金額', sales.discounts], ['退款金額', sales.refunds],
    ['淨營收', sales.net], ['上期淨營收', sales.previous], ['營收成長率 (%)', sales.growth], ['結帳單數', sales.orders],
    ['結帳桌次', visits.count], ['已登記人數桌次', visits.known], ['用餐人數', visits.guests], ['人均消費', visits.perGuest],
    ['完整成本單數', cost.covered], ['完整成本訂單營收', cost.revenue], ['食材成本', cost.total], ['食材毛利', cost.profit],
    ['食材毛利率 (%)', cost.margin], ['送單數', orders.placed], ['取消單數', orders.cancelled],
    ['服務呼叫', service.calls], ['已接手', service.accepted], ['已完成', service.completed],
    ['平均接手秒數', service.responseSeconds], ['平均完成秒數', service.resolutionSeconds], [],
    ['工作站', '品項行數', '份數', '平均等候秒數', '平均製作秒數', '平均待送秒數'],
    ...stations.map(/* 展開每站的品項和時間 */ row => [stationLabels[row.station], row.lines, row.portions, ...phases.map(/* 依欄位順序取值 */ ([field]) => row[field])]),
  ];
  // 含 UTF-8 識別標記的試算表文字檔。
  const blob = new Blob(['\uFEFF', rows.map(/* 以逗號串出一行資料 */ row => row.join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a'); // 觸發瀏覽器下載用的暫時連結。
  link.href = URL.createObjectURL(blob);
  link.download = `restaurant-operations-${period.start}_${period.asOf.slice(0, 10)}.csv`;
  link.click();
  // 完成下載後釋放網址。
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** 把 stations 各站的接單、製作及待送秒數畫在同一比例尺。 */
function StationChart({ stations }: { stations: Performance[] }) {
  // 以各站三段時間總和的最大值換算長度，避免除以零。
  const max = Math.max(0.01, ...stations.map(/* 計算每站總秒數 */ row => phases.reduce(/* 累加有紀錄的階段 */ (sum, [key]) => sum + (row[key] ?? 0), 0)));
  return (
    <figure aria-label="各站平均處理秒數" className={box}>
      <figcaption className="font-bold text-lg">各站平均處理秒數</figcaption>
      {!stations.length && <p>區間內沒有已結帳的出餐紀錄。</p>}
      {stations.map(/* 顯示站名、份數與耗時 */ row => (
        <div key={row.station} className="space-y-2 pb-2">
          <div className="flex justify-between"><b>{stationLabels[row.station]}</b><span>{row.lines} 項 · {row.portions} 份</span></div>
          <div aria-hidden="true" className="h-3 flex bg-slate-100 rounded-full overflow-hidden">
            {phases.map(/* 以該段秒數決定寬度 */ ([key, , color]) => <span key={key} className={color} style={{ width: (row[key] ?? 0) / max * 100 + '%' }} />)}
          </div>
          <div className="flex gap-3 flex-wrap text-xs text-slate-600">
            {phases.map(/* 顯示顏色和實際時間 */ ([key, label, color]) => (
              <span key={key}><i className={`inline-block w-2 h-2 rounded-full mr-1 ${color}`} />{label} {duration(row[key])}</span>
            ))}
          </div>
        </div>
      ))}
      <p className="text-slate-500 text-xs">依已結帳的品項行數計算各段平均，沒有時間紀錄的階段不列入平均。</p>
    </figure>
  );
}

/** 以 report 顯示同期營收、人均、成本覆蓋及內外場效率。 */
function Overview({ report }: { report: Report }) {
  // 統計快照中的收支、桌次、時間範圍、成本、送單、服務與站別明細。
  const { sales, visits, period, cost, orders, service, stations } = report;
  // 兩期長條共用的營收上限，兩期為零時仍可換算比例。
  const scale = Math.max(sales.previous, sales.net, 1);
  return (
    <>
      <p className="text-slate-600">台灣時間 {period.start} 至 {period.asOf} · 退款沖回原銷售日</p>
      <div className="grid gap-4 lg:grid-cols-3">
        <section className="p-5 bg-indigo-950 rounded-2xl text-indigo-100 space-y-3">
          <h2 className="font-bold text-xl text-white">淨營收 {cash(sales.net)}</h2>
          <p>折抵前銷售額 {cash(sales.gross)}</p>
          <p>折抵 {cash(sales.discounts)} · 退款 {cash(sales.refunds)}</p>
          <p>有效結帳 {sales.orders} 單 · {visits.count} 桌次</p>
        </section>
        <section className={box}>
          <h2 className="font-bold text-xl">人均消費 {cash(visits.perGuest)}</h2>
          <p>登記 {visits.guests} 人 · {visits.known} / {visits.count} 桌次</p>
          <p className="text-slate-500">同桌加點只計一次人數，未登記人數的桌次和金額均排除於人均計算。</p>
        </section>
        <section className={box}>
          <h2 className="font-bold text-xl">食材毛利 {cash(cost.profit)}</h2>
          <p>完整成本 {cost.covered} / {sales.orders} 單</p>
          {cost.covered ? <>
            <p>對應營收 {cash(cost.revenue)} · 食材 {cash(cost.total)}</p>
            <p>食材毛利率 {cost.margin == null ? '—' : cost.margin + '%'}</p>
          </> : <p>尚無完整配方的結帳紀錄</p>}
          <p className="text-slate-500 text-xs">只計全單都有扣料紀錄的餐點。尚未扣除人事、租金等費用。</p>
        </section>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <figure className={box}>
          <figcaption className="font-bold text-lg">同期淨營收比較</figcaption>
          {([['本期', sales.net, 'bg-indigo-600'], ['上期', sales.previous, 'bg-slate-400']] as const).map(/* 以相同比例比較兩期 */ ([label, value, color]) => (
            <div key={label} className="space-y-1.5">
              <div className="flex justify-between"><span>{label}</span><b>{cash(value)}</b></div>
              <div className="h-3 rounded-full bg-slate-100 overflow-hidden">
                <div className={`h-full ${color}`} style={{ width: value / scale * 100 + '%' }} />
              </div>
            </div>
          ))}
          <p>{sales.growth == null ? '上期無營收，無法計算成長率' : `較上期 ${sales.growth > 0 ? '+' : ''}${sales.growth}%`}</p>
          <p className="text-xs text-slate-500">比較區間 {period.previousStart} 至 {period.previousEnd}，截止時刻相同。</p>
        </figure>
        <StationChart stations={stations} />
      </div>
      <section className={box}>
        <h2 className="font-bold text-lg">外場服務與取消情況</h2>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div><b>完成 {service.completed} / {service.calls} 次呼叫</b><p>曾接手 {service.accepted} 次</p></div>
          <div><b>{duration(service.responseSeconds)}</b><p>呼叫至接手</p></div>
          <div><b>{duration(service.resolutionSeconds)}</b><p>呼叫至完成</p></div>
          <div><b>取消 {orders.cancelled} / {orders.placed} 單</b><p>依送單時間統計</p></div>
        </div>
        <p className="text-xs text-slate-500">服務依呼叫時間統計。接手與完成平均秒數各自只計有紀錄的事件。</p>
      </section>
    </>
  );
}

/** 查詢所選天數的進階營運資料，refreshId 變動時立即刷新。 */
export default function OperationsPanel({ refreshId }: { refreshId: number }) {
  const [days, setDays] = useState(7); // 目前比較的天數，預設近七天。
  const [tick, setTick] = useState(0); // 分頁可見時遞增以觸發定時更新。
  // 所選區間的分析快照與讀取失敗狀態。
  const { data, failed } = useAdminData<Report>('operations?days=' + days, refreshId + tick, ['report_updated']);
  // 只在分析頁開啟期間排程。
  useEffect(() => {
    // 每分鐘檢查頁面是否可見的排程。
    const timer = setInterval(/* 略過背景分頁 */ () => {
      if (document.visibilityState === 'visible') {
        // 觸發下次查詢。
        setTick(n => n + 1);
      }
    }, 60000);
    // 離開頁面時停止更新。
    return () => clearInterval(timer);
  }, []);
  return (
    <main className="max-w-7xl mx-auto w-full p-4 lg:p-8 text-slate-800 space-y-5 text-sm tabular-nums">
      <div className="flex gap-3 flex-wrap items-center justify-between">
        <div className="flex gap-2">
          {[7, 30, 90].map(/* 產生日期區間按鈕 */ d => (
            <button key={d} aria-pressed={days === d} onClick={/* 套用所選天數 */ () => setDays(d)}
              className="px-4 py-2 rounded-xl font-bold bg-white text-slate-600 aria-pressed:bg-indigo-600 aria-pressed:text-white">
              近 {d} 天
            </button>
          ))}
        </div>
        <button disabled={!data || failed} className="bg-emerald-700 text-white font-bold px-4 py-2 rounded-xl disabled:opacity-50"
          onClick={/* 下載畫面上的統計快照 */ () => data && exportSummary(data)}>匯出分析 CSV</button>
      </div>
      {failed && <p role="alert">進階分析暫時無法更新，請按刷新後再匯出。</p>}
      {data ? <Overview report={data} /> : !failed && <p role="status">正在讀取營運資料…</p>}
    </main>
  );
}
