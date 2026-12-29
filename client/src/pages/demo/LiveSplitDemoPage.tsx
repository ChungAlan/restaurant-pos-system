import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useStaff } from '../../lib/staff';
import { orderLink } from '../../lib/orderLink';
import { useLatestRequest } from '../../lib/useLatestRequest';
import { ArrowLeft, MonitorPlay, RefreshCw } from 'lucide-react';
import type { PosTable } from '../../types';

/** 在同一個展示頁連動顧客、廚房和外場工作台。 */
export default function LiveSplitDemoPage() {
  const { api } = useStaff(); // 具備工作台身分的查詢工具。
  const [tables, setTables] = useState<PosTable[]>(); // 未讀取時為 undefined，空清單則代表尚未設定桌位。
  const [currentTable, setCurrentTable] = useState<PosTable>(); // 最近一次查詢成功的桌號和用餐憑證。
  const [frameKey, setFrameKey] = useState(0); // 即使網址相同也能強制重建顧客頁的序號。
  const [loadFailed, setLoadFailed] = useState(false); // 讀取失敗時保留原畫面，提示使用者重試。
  const begin = useLatestRequest(); // 新查詢或離開展示頁時中止舊請求。

  /**
   * 只讓最新的掃碼或換桌請求更新桌況與顧客頁，避免清桌前的憑證覆蓋新連結。
   * @param tableCode 要展示的桌號，若該桌已不存在則選取第一桌
   */
  const loadTables = useCallback((tableCode: string) => {
    const signal = begin(); // 本次載入的取消訊號。
    // 收到回應後才一起替換桌位、憑證與顧客頁。
    return api.get<{ tables: PosTable[] }>('/api/pos/tables', { signal, timeout: 10000 }).then(({ data }) => {
      if (signal.aborted) {
        return;
      }
      setTables(data.tables);
      setCurrentTable(data.tables.find(/* 按指定桌號選取最新桌次 */ table => table.table_code === tableCode) ?? data.tables[0]);
      setFrameKey(/* 重新掃描同一張桌碼也要重載 */ key => key + 1);
      setLoadFailed(false);
    }).catch(/* 被新請求取代時不必提示重試 */ () => {
      if (!signal.aborted) {
        setLoadFailed(true);
      }
    });
  }, [api, begin]);

  // 初次進入預設展示 A1，後續由換桌或掃碼按鈕指定桌號。
  useEffect(() => {
    void loadTables('A1');
  }, [loadTables]);

  const customerUrl = currentTable ? orderLink(currentTable) : ''; // 帶入目前桌次憑證的點餐連結。

  return (
    <div className="h-screen bg-slate-950 text-white flex flex-col overflow-hidden">
      {/* 頂部展示控制列 */}
      <header className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3">
          <Link
            to="/"
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <MonitorPlay className="w-5 h-5 text-orange-400" />
          <span className="font-bold text-sm">單頁三端即時分屏 Demo 模式</span>
          <span className="hidden md:inline text-xs text-slate-400">
            左：顧客掃碼點餐 → 中：廚房 KDS 即時接單 → 右：外場 POS 收銀清桌
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-400">切換模擬桌位：</span>
          {tables?.map(/* 列出可切換的桌號 */ (t) => (
            <button
              key={t.id}
              onClick={/* 換桌前先確認新桌次的有效憑證 */ () => void loadTables(t.table_code)}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold transition ${
                currentTable?.table_code === t.table_code
                  ? 'bg-orange-500 text-white'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              {t.table_code}
            </button>
          ))}

          <button
            onClick={/* 重新掃描目前展示的桌號 */ () => void loadTables(currentTable?.table_code ?? 'A1')}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-semibold"
            title="清桌重置 Token 後，點此重新模擬掃描新 QR Code"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            重新掃碼（載入新 Token）
          </button>

          <Link
            to="/admin"
            className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-bold"
          >
            前往老闆報表
          </Link>
        </div>
      </header>
      {loadFailed && <p role="alert" className="bg-amber-100 px-4 py-2 text-sm text-amber-900">桌況讀取失敗，請重新選桌或掃碼。</p>}

      {/* 三欄並排即時預覽 */}
      <main className="flex-1 grid grid-cols-1 xl:grid-cols-12 gap-2 p-2 overflow-hidden">
        {/* 左：顧客手機模擬框 */}
        <section className="xl:col-span-3 flex flex-col bg-slate-900 rounded-2xl border border-slate-800 overflow-hidden">
          <div className="px-3 py-1.5 bg-orange-600/20 border-b border-slate-800 text-xs font-bold text-orange-300">
            1. 顧客手機端（{currentTable?.table_code || '...'} 桌）
          </div>
          {customerUrl ? (
            <iframe
              key={`${customerUrl}-${frameKey}`}
              src={customerUrl}
              title="Customer QR Ordering"
              className="flex-1 w-full bg-white"
            />
          ) : (
            <div className="flex-1 flex items-center justify-center text-xs text-slate-500">
              {loadFailed ? '無法取得桌位' : tables ? '尚未設定桌位' : '載入桌位中...'}
            </div>
          )}
        </section>

        {/* 中：廚房內場 KDS */}
        <section className="xl:col-span-4 flex flex-col bg-slate-900 rounded-2xl border border-slate-800 overflow-hidden">
          <div className="px-3 py-1.5 bg-blue-600/20 border-b border-slate-800 text-xs font-bold text-blue-300">
            2. 廚房內場 KDS 看板
          </div>
          <iframe src="/kitchen" title="Kitchen KDS" className="flex-1 w-full bg-slate-950" />
        </section>

        {/* 右：外場收銀 POS */}
        <section className="xl:col-span-5 flex flex-col bg-slate-900 rounded-2xl border border-slate-800 overflow-hidden">
          <div className="px-3 py-1.5 bg-emerald-600/20 border-b border-slate-800 text-xs font-bold text-emerald-300">
            3. 外場收銀 POS 與桌況
          </div>
          <iframe src="/pos" title="POS Cashier" className="flex-1 w-full bg-slate-100" />
        </section>
      </main>
    </div>
  );
}
