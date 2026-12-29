import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ChefHat, RefreshCw, Search, Volume2, VolumeX, Wifi, WifiOff } from 'lucide-react';
import { useStaff } from '../../lib/staff';
import { stationLabels, stations } from '../../lib/menu';
import type { Station } from '../../types';
import Availability from './Availability';
import PrepSummary from './PrepSummary';
import TicketBoard from './TicketBoard';
import { useKitchenOrders } from './useKitchenOrders';

/** 使用 Web Audio API 播放新單的兩聲提示音，播完釋放音訊資源。 */
function playNewOrderChime() {
  try {
    // 瀏覽器支援的音訊環境建構子。
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx(); // 這次提示聲使用的音訊環境。
    const now = ctx.currentTime; // 排定各音起點的音訊時間，單位為秒。
    // 提示聲結束後釋放音訊資源。
    window.setTimeout(() => void ctx.close(), 1000);

    // 提示音的頻率、相對起點與長度。
    const notes = [
      { freq: 880, start: 0, duration: 0.16 },
      { freq: 1174.66, start: 0.14, duration: 0.28 },
    ];

    // 依每個頻率和時長設定音量曲線。
    notes.forEach(({ freq, start, duration }) => {
      const osc = ctx.createOscillator(); // 產生指定頻率的振盪器。
      const gain = ctx.createGain(); // 控制起始音量與衰減速度的節點。
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + start);
      gain.gain.setValueAtTime(0.18, now + start);
      gain.gain.exponentialRampToValueAtTime(0.001, now + start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + start);
      osc.stop(now + start + duration);
    });
  } catch {
    // 瀏覽器阻擋自動播放時略過
  }
}

const views = ['訂單看板', '備餐彙總', '售完控管'] as const; // 廚房工作台的三種檢視。
type View = typeof views[number];

/**
 * 決定工作站與檢視按鈕的樣式。
 * @param active 這個選項是否已選取
 */
function tabStyle(active: boolean) {
  return 'flex-1 whitespace-nowrap rounded-xl px-3 py-2.5 text-sm font-bold transition sm:flex-none ' +
    (active ? 'bg-orange-400 text-slate-950' : 'text-slate-300 hover:bg-slate-800');
}

/** 管理廚房看板的工作站、分頁和提示音偏好。 */
export default function KitchenKdsPage() {
  const [params, setParams] = useSearchParams(); // 網址上的工作站篩選狀態。
  // 只接受系統有設定的站別。
  const station = stations.find(/* 只採用網址中有效的站別 */ value => value === params.get('station'));
  const [view, setView] = useState<View>('訂單看板'); // 目前顯示的廚房檢視。
  const [sound, setSound] = useState(true); // 是否在收到新單時播放提示音。

  /**
   * 更新網址中的工作站，保留其他查詢條件。
   * @param value 要切換的工作站，省略表示全部
   */
  function selectStation(value?: Station) {
    // 只變更工作站參數。
    setParams(current => {
      if (value) {
        current.set('station', value);
      } else {
        current.delete('station');
      }
      return current;
    }, { replace: true });
  }
  /** 切換新單提示音，啟用時試播。 */
  function toggleSound() {
    if (!sound) {
      playNewOrderChime();
    }
    setSound(!sound);
  }

  return (
    <Workspace key={station ?? 'all'} station={station} selectStation={selectStation} sound={sound}
      toggleSound={toggleSound} view={view} setView={setView} />
  );
}

interface WorkspaceProps {
  station?: Station;
  selectStation: (value?: Station) => void;
  sound: boolean;
  toggleSound: () => void;
  view: View;
  setView: (view: View) => void;
}

/** 依 station 顯示工作區，用 selectStation 切站、sound 和 toggleSound 控制音效、view 和 setView 切換看板。 */
function Workspace({ station, selectStation, sound, toggleSound, view, setView }: WorkspaceProps) {
  const { user, logout } = useStaff(); // 目前登入的內場人員與登出操作。
  // 訂單、同步狀態與推進出餐進度的操作。
  const { orders, connected, failed, busy, message, sync, advance } = useKitchenOrders(station, /* 依最新音效偏好提示新單 */ () => {
    if (sound) {
      playNewOrderChime();
    }
  });
  const [search, setSearch] = useState(''); // 桌號或餐點名稱的搜尋內容。
  const [version, setVersion] = useState(0); // 手動同步時用來重建供應面板的序號。
  const query = search.trim().toLowerCase(); // 去頭尾空白且忽略大小寫的關鍵字。
  // 符合桌號或品項條件的訂單，供看板和彙總共用。
  const shown = useMemo(/* 訂單或搜尋條件改變才重算 */ () => {
    if (!orders || !query) {
      return orders;
    }
    return orders.map(/* 桌號相符就保留整張訂單 */ order => {
      if (order.table_code?.toLowerCase().includes(query)) {
        return order;
      }
      return { ...order, items: order.items.filter(/* 否則只保留符合名稱的餐點 */ item => item.item_name_snapshot.toLowerCase().includes(query)) };
    }).filter(/* 排除沒有符合品項的訂單 */ order => order.items.length);
  }, [orders, query]);

  // 工具列按鈕的共用樣式。
  const control = 'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 text-xs font-semibold hover:bg-slate-700';
  const availability = view === '售完控管'; // 售完控管頁使用獨立的菜單查詢。
  return (
    <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 bg-slate-900 px-4 py-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <Link to="/" className={control} aria-label="返回首頁"><ArrowLeft size={18} /></Link>
          <ChefHat className="shrink-0 text-orange-400" size={28} />
          <div className="min-w-0">
            <h1 className="text-lg font-bold tracking-wide sm:text-xl">廚房內場看板</h1>
            <p className="break-all text-xs text-slate-400">{user.displayName} · {station ? stationLabels[station] : '全部工作站'}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`flex items-center gap-1.5 pr-1 text-xs font-semibold ${connected ? 'text-emerald-300' : 'text-amber-300'}`}>
            {connected ? <Wifi size={15} /> : <WifiOff size={15} />}
            {connected ? '即時連線中' : '正在連線'}
          </span>
          <button onClick={toggleSound} aria-pressed={sound} className={control}>
            {sound ? <Volume2 size={16} className="text-amber-300" /> : <VolumeX size={16} />}
            {sound ? '音效開' : '已靜音'}
          </button>
          <button className={control} onClick={/* 同步訂單與供應狀態 */ () => {
            sync();
            // 遞增重載序號。
            setVersion(previous => previous + 1);
          }}><RefreshCw size={14} />重新同步</button>
          <button className={control + ' text-rose-300'} onClick={logout}>登出</button>
        </div>
      </header>
      <main className="flex flex-1 flex-col gap-4 p-3 sm:p-6">
        <div className="flex flex-col justify-between gap-3 xl:flex-row xl:items-center">
          <nav aria-label="廚房工作站" className="flex rounded-2xl border border-slate-800 bg-slate-900 p-1">
            <button className={tabStyle(!station)} aria-pressed={!station}
              onClick={/* 取消工作站篩選 */ () => selectStation()}>全部</button>
            {stations.map(/* 建立各工作站按鈕 */ value => (
              <button key={value} className={tabStyle(station === value)} aria-pressed={station === value}
                onClick={/* 切換到指定工作站 */ () => selectStation(value)}>{stationLabels[value]}</button>
            ))}
          </nav>
          <nav aria-label="看板模式" className="flex">
            {views.map(/* 顯示各種檢視選項 */ value => (
              <button key={value} aria-pressed={view === value}
                className={`flex-1 whitespace-nowrap border-b-2 px-2 py-2 text-sm font-bold sm:px-4 ${
                  view === value ? 'border-orange-400 text-orange-300' : 'border-slate-800 text-slate-400 hover:text-white'
                }`}
                onClick={/* 切換分頁時清除舊搜尋條件 */ () => {
                  setView(value);
                  setSearch('');
                }}>{value}</button>
            ))}
          </nav>
          <label className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-3 text-sm text-slate-300 focus-within:border-orange-400">
            <Search size={16} />
            <input className="min-h-11 min-w-0 flex-1 bg-transparent outline-none" type="search"
              aria-label={availability ? '搜尋餐點' : '搜尋桌號或餐點'}
              placeholder={availability ? '搜尋餐點' : '搜尋桌號或餐點'} value={search}
              onChange={/* 更新搜尋內容 */ event => setSearch(event.target.value)} />
          </label>
        </div>
        {availability ? (
          <Availability key={version} station={station} query={search} />
        ) : (
          <>
            {(failed || message) && <p role="alert" className="rounded-xl bg-rose-400/10 px-3 py-2 text-sm text-rose-200">
              {failed ? '讀取訂單失敗，請重新同步後再操作。' : message}
            </p>}
            {!shown ? !failed && <p>同步訂單中…</p> : view === '備餐彙總' ? (
              <PrepSummary orders={shown} />
            ) : (
              <TicketBoard orders={shown} allowBatch={!station && !query} busy={busy} failed={failed} advance={advance} />
            )}
          </>
        )}
      </main>
    </div>
  );
}
