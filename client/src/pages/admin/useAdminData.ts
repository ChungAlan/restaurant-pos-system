import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { useStaff } from '../../lib/staff';
import { useLatestRequest } from '../../lib/useLatestRequest';

export function useAdminData<T>(path: string, refreshId: number, events: string[] = []) {
  const { api, socket } = useStaff();
  const begin = useLatestRequest();
  const [result, setResult] = useState<{ path: string; data: T }>();
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const refresh = useCallback(() => {
    const signal = begin();
    return api.get<T>('/api/admin/' + path, { signal }).then(response => {
      if (!signal.aborted) {
        setResult({ path, data: response.data });
        setFailed(false);
      }
    }).catch(() => {
      if (!signal.aborted) {
        setFailed(true);
      }
    });
  }, [api, begin, path]);
  const names = ['connect', ...events].join(' ');
  useEffect(() => {
    void refresh();
    const load = () => void refresh();
    for (const event of names.split(' ')) {
      socket.on(event, load);
    }
    return () => {
      for (const event of names.split(' ')) {
        socket.off(event, load);
      }
    };
  }, [refresh, refreshId, socket, names]);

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
