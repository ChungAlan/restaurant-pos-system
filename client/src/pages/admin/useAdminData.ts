import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';

/**
 * 管理後台分頁的資料查詢、通知訂閱及儲存狀態。
 * @param path 相對於管理 API 的查詢路徑
 * @param refreshId 手動刷新或排程更新的序號
 * @param events 需要觸發重讀的額外 Socket.IO 事件
 */
export function useAdminData<T>(path: string, refreshId: number, events: string[] = []) {
  const { api, socket } = useStaff(); // 登入工作台的 HTTP 客戶端與通知連線。
  const begin = useLatestRequest(); // 替換前次讀取的控制函式。
  // 連同查詢路徑保存資料，避免跨區間顯示舊結果。
  const [result, setResult] = useState<{ path: string; data: T }>();
  const [error, setError] = useState(''); // 最近一次寫入被拒絕的原因。
  const [failed, setFailed] = useState(false); // 查詢失敗時禁止送出依賴舊狀態的操作。
  const [saving, setSaving] = useState(false); // 寫入期間鎖定表單。
  /** 重新取得本頁資料，只接受最後一次查詢的回應。 */
  const refresh = useCallback(() => {
    const signal = begin(); // 讓過期回應無法覆蓋新資料的訊號。
    return api.get<T>('/api/admin/' + path, { signal }).then(/* 只更新仍有效的查詢結果 */ response => {
      if (!signal.aborted) {
        setResult({ path, data: response.data });
        setFailed(false);
      }
    }).catch(/* 略過主動中止的請求 */ () => {
      if (!signal.aborted) {
        setFailed(true);
      }
    });
  }, [api, begin, path]);
  const names = ['connect', ...events].join(' '); // 將重連與自訂事件整理成穩定的訂閱清單。
  // 先讀取再監聽重連和資料異動。
  useEffect(() => {
    void refresh();
    /** 收到訂閱事件時啟動查詢，忽略事件附帶的資料。 */
    const load = () => void refresh();
    // 掛載時需監聽的事件名稱。
    for (const event of names.split(' ')) {
      socket.on(event, load);
    }
    // 移除本分頁的監聽函式。
    return () => {
      // 卸載時須移除的同一組事件。
      for (const event of names.split(' ')) {
        socket.off(event, load);
      }
    };
  }, [refresh, refreshId, socket, names]);

  /**
   * 送出異動後重讀快照，遇到版本衝突也更新畫面，回傳是否寫入成功。
   * @param method 要使用的 HTTP 寫入方法
   * @param route 管理 API 下的資源路徑
   * @param data 後端要驗證的表單內容
   */
  async function save(method: 'post' | 'patch' | 'put', route: string, data: unknown) {
    setSaving(true);
    setError('');
    try {
      await api.request({ method, url: '/api/admin/' + route, data });
      await refresh();
      return true;
    } catch (err) {
      setError((axios.isAxiosError(err) && err.response?.data?.message) || '儲存失敗，請再試一次');
      if (axios.isAxiosError(err) && err.response?.status === 409) {
        await refresh();
      }
      return false;
    } finally {
      setSaving(false);
    }
  }
  return { data: result?.path === path ? result.data : undefined, failed, error, saving, save };
}
