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

/** 依 station 工作站及 query 關鍵字篩選可調整供應狀態的餐點。 */
export default function Availability({ station, query }: Props) {
  const { api, socket } = useStaff(); // 內場查詢工具與即時連線。
  const begin = useLatestRequest(); // 用來中止前次查詢的函式。
  const [items, setItems] = useState<MenuItem[]>(); // 供應狀態清單，尚未取得時不顯示操作。
  const [busy, setBusy] = useState(false); // 寫入期間避免重複切換。
  const [error, setError] = useState(''); // 操作失敗時提供給廚房的提示。
  const [failed, setFailed] = useState(false); // 供應狀態讀取失敗的標記。
  /** 載入廚房可管理的品項，忽略過期回應。 */
  const load = useCallback(() => {
    const signal = begin(); // 本輪查詢的中止訊號。
    return api.get<MenuData>('/api/menu', { signal, timeout: 10000 }).then(/* 僅套用最新一次回傳的菜單 */ ({ data }) => {
      if (!signal.aborted) {
        setItems(data.items);
        setFailed(false);
      }
    }).catch(/* 略過主動取消的查詢 */ () => {
      if (!signal.aborted) {
        setItems(undefined);
        setFailed(true);
      }
    });
  }, [begin, api]);

  // 菜單異動或連線恢復時重新讀取。
  useEffect(() => {
    socket.on('menu_updated', load);
    socket.on('connect', load);
    void load();
    // 離開頁面時停止監聽。
    return () => {
      socket.off('menu_updated', load);
      socket.off('connect', load);
    };
  }, [socket, load]);

  /**
   * 切換臨時售罄標記並重新確認供應狀態。
   * @param item 畫面上選取的餐點及其原始狀態
   */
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

  // 符合目前工作站和查詢條件的品項。
  const visible = items?.filter(/* 比對工作站和搜尋詞 */ item => (!station || station === item.station) && matchesMenu(item, query));
  return (
    <section aria-label="售完控管">
      <p className="mb-4 text-sm text-slate-400">標記售完會立即停止新點餐，已接訂單照常製作。恢復供應不會增加庫存。</p>
      {(failed || error) && <p role="alert" className="mb-3 text-rose-300">{failed ? '讀取菜單失敗，請重新同步' : error}</p>}
      {!items && !failed && <p>同步菜單中…</p>}
      {visible?.length === 0 && <p className="py-8 text-slate-400">沒有符合條件的上架餐點</p>}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {visible?.map(/* 顯示各品項可執行的操作 */ item => {
          const paused = !!item.kitchen_sold_out; // 是否已由廚房標為售罄。
          const action = paused ? '恢復供應' : '標記售完'; // 提示下一次操作會恢復或停止供應。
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
                onClick={/* 切換這道餐點的供應狀態 */ () => toggle(item)}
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
