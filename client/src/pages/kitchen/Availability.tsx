import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { matchesMenu, stationLabels } from '../../lib/menu';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';
import type { MenuData, MenuItem, Station } from '../../types';

interface Props {
  station?: Station;
  query: string;
}

export default function Availability({ station, query }: Props) {
  const { api, socket } = useStaff();
  const begin = useLatestRequest();
  const [items, setItems] = useState<MenuItem[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    const signal = begin();
    return api.get<MenuData>('/api/menu', { signal, timeout: 10000 }).then(({ data }) => {
      if (!signal.aborted) {
        setItems(data.items);
        setFailed(false);
      }
    }).catch(() => {
      if (!signal.aborted) {
        setItems(undefined);
        setFailed(true);
      }
    });
  }, [begin, api]);

  useEffect(() => {
    socket.on('menu_updated', load);
    socket.on('connect', load);
    void load();
    return () => {
      socket.off('menu_updated', load);
      socket.off('connect', load);
    };
  }, [socket, load]);

  async function toggle(item: MenuItem) {
    setBusy(true);
    setError('');
    try {
      await api.patch(`/api/kitchen/menu/${item.id}/availability`, {
        soldOut: !item.kitchen_sold_out, expectedRevision: item.revision,
      }, { timeout: 10000 });
    } catch (err) {
      setError(axios.isAxiosError(err) && err.response?.data?.message || '操作失敗，請重新同步');
    } finally {
      await load();
      setBusy(false);
    }
  }

  const visible = items?.filter(item => (!station || station === item.station) && matchesMenu(item, query));
  return (
    <section aria-label="售完控管">
      <p className="mb-4 text-sm text-slate-400">標記售完會立即停止新點餐，已接訂單照常製作。恢復供應不會增加庫存。</p>
      {(failed || error) && <p role="alert" className="mb-3 text-rose-300">{failed ? '讀取菜單失敗，請重新同步' : error}</p>}
      {!items && !failed && <p>同步菜單中…</p>}
      {visible?.length === 0 && <p className="py-8 text-slate-400">沒有符合條件的上架餐點</p>}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {visible?.map(item => {
          const paused = !!item.kitchen_sold_out;
          const action = paused ? '恢復供應' : '標記售完';
          return (
            <article key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-700 bg-slate-800 p-4">
              <div className="min-w-0 flex-1">
                <p className="text-xs text-slate-300">
                  {stationLabels[item.station]} · {item.stock === null ? '不限量' : '庫存 ' + item.stock + ' 份'}
                </p>
                <h3 className="my-1 break-all text-lg font-bold">{item.name}</h3>
                <p className={paused || item.stock === 0 ? 'text-sm text-rose-300' : 'text-sm text-emerald-300'}>
                  {paused ? '廚房已標記售完' : item.stock === 0 ? '庫存已售完' : '供應中'}
                </p>
              </div>
              <button disabled={busy || (!paused && item.stock === 0)} aria-label={action + ' ' + item.name}
                onClick={() => toggle(item)}
                className={`min-h-11 rounded-xl px-3 text-sm font-bold disabled:opacity-40 ${
                  paused ? 'bg-emerald-700 hover:bg-emerald-600' : 'bg-slate-700 text-rose-200 hover:bg-slate-600'
                }`}>
                {action}
              </button>
            </article>
          );
        })}
      </div>
    </section>
  );
}
