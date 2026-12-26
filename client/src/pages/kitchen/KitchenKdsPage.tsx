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

// 用瀏覽器原生 Web Audio API 產生兩音階「叮咚」提示音，免外部音檔
function playNewOrderChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    window.setTimeout(() => void ctx.close(), 1000);

    const notes = [
      { freq: 880, start: 0, duration: 0.16 },
      { freq: 1174.66, start: 0.14, duration: 0.28 },
    ];

    notes.forEach(({ freq, start, duration }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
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

const views = ['訂單看板', '備餐彙總', '售完控管'] as const;
type View = typeof views[number];

function tabStyle(active: boolean) {
  return 'flex-1 whitespace-nowrap rounded-xl px-3 py-2.5 text-sm font-bold transition sm:flex-none ' +
    (active ? 'bg-orange-400 text-slate-950' : 'text-slate-300 hover:bg-slate-800');
}

export default function KitchenKdsPage() {
  const [params, setParams] = useSearchParams();
  const station = stations.find(value => value === params.get('station'));
  const [view, setView] = useState<View>('訂單看板');
  const [sound, setSound] = useState(true);

  function selectStation(value?: Station) {
    setParams(current => {
      if (value) {
        current.set('station', value);
      } else {
        current.delete('station');
      }
      return current;
    }, { replace: true });
  }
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

function Workspace({ station, selectStation, sound, toggleSound, view, setView }: WorkspaceProps) {
  const { user, logout } = useStaff();
  const { orders, connected, failed, busy, message, sync, advance } = useKitchenOrders(station, () => {
    if (sound) {
      playNewOrderChime();
    }
  });
  const [search, setSearch] = useState('');
  const [version, setVersion] = useState(0);
  const query = search.trim().toLowerCase();
  const shown = useMemo(() => {
    if (!orders || !query) {
      return orders;
    }
    return orders.map(order => {
      if (order.table_code?.toLowerCase().includes(query)) {
        return order;
      }
      return { ...order, items: order.items.filter(item => item.item_name_snapshot.toLowerCase().includes(query)) };
    }).filter(order => order.items.length);
  }, [orders, query]);

  const control = 'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 text-xs font-semibold hover:bg-slate-700';
  const availability = view === '售完控管';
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
          <button className={control} onClick={() => {
            sync();
            setVersion(previous => previous + 1);
          }}><RefreshCw size={14} />重新同步</button>
          <button className={control + ' text-rose-300'} onClick={logout}>登出</button>
        </div>
      </header>
      <main className="flex flex-1 flex-col gap-4 p-3 sm:p-6">
        <div className="flex flex-col justify-between gap-3 xl:flex-row xl:items-center">
          <nav aria-label="廚房工作站" className="flex rounded-2xl border border-slate-800 bg-slate-900 p-1">
            <button className={tabStyle(!station)} aria-pressed={!station} onClick={() => selectStation()}>全部</button>
            {stations.map(value => (
              <button key={value} className={tabStyle(station === value)} aria-pressed={station === value}
                onClick={() => selectStation(value)}>{stationLabels[value]}</button>
            ))}
          </nav>
          <nav aria-label="看板模式" className="flex">
            {views.map(value => (
              <button key={value} aria-pressed={view === value}
                className={`flex-1 whitespace-nowrap border-b-2 px-2 py-2 text-sm font-bold sm:px-4 ${
                  view === value ? 'border-orange-400 text-orange-300' : 'border-slate-800 text-slate-400 hover:text-white'
                }`}
                onClick={() => {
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
              onChange={event => setSearch(event.target.value)} />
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
