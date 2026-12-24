import { useCallback, useEffect, useRef } from 'react';

// 僅用於可被下一次刷新取代的讀取，不能取消送單或結帳等寫入。
export function useLatestRequest() {
  const active = useRef<AbortController | null>(null);
  const cancel = useCallback(() => {
    active.current?.abort();
  }, []);

  useEffect(() => cancel, [cancel]);

  return useCallback(() => {
    cancel();
    active.current = new AbortController();
    return active.current.signal;
  }, [cancel]);
}
