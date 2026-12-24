import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useStaff } from '../../lib/staff';
import { ArrowLeft, MonitorPlay, RefreshCw } from 'lucide-react';
import type { PosTable } from '../../types';

export default function LiveSplitDemoPage() {
  const { api } = useStaff();
  const [tables, setTables] = useState<PosTable[]>([]);
  const [selectedTableCode, setSelectedTableCode] = useState('A1');
  const [frameKey, setFrameKey] = useState(0);

  const loadTables = useCallback(async () => {
    try {
      const res = await api.get<{ tables: PosTable[] }>('/api/pos/tables');
      const list = res.data.tables || [];
      setTables(list);
      if (list.length > 0 && !list.some((t) => t.table_code === selectedTableCode)) {
        setSelectedTableCode(list[0].table_code);
      }
    } catch (err) {
      console.error('Failed to load tables for demo:', err);
    }
  }, [api, selectedTableCode]);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      if (!cancelled) {
        await loadTables();
      }
    }
    init();
    return () => {
      cancelled = true;
    };
  }, [loadTables]);

  const currentTable = tables.find((t) => t.table_code === selectedTableCode) || tables[0];
  const customerUrl = currentTable
    ? `/order/${currentTable.table_code}?token=${currentTable.session_token}`
    : '';

  const handleRefreshCustomerToken = async () => {
    await loadTables();
    setFrameKey((k) => k + 1);
  };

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
          {tables.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setSelectedTableCode(t.table_code);
                setFrameKey((k) => k + 1);
              }}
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
            onClick={handleRefreshCustomerToken}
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
              載入桌位中...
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
