import { useCallback, useEffect, useRef } from 'react';

/** 在新查詢開始時中止前一次讀取，提供本次取消訊號。只適用於讀取，不能用於送單或結帳。 */
export function useLatestRequest() {
  const active = useRef<AbortController | null>(null); // 跨渲染保留最近一次查詢的取消控制器。
  /** 中止尚未結束的上一次讀取，重複呼叫也安全。 */
  const cancel = useCallback(() => {
    active.current?.abort();
  }, []);

  // 元件卸載時中止讀取。
  useEffect(() => cancel, [cancel]);

  return useCallback(/* 先取消舊查詢再傳回新訊號 */ () => {
    cancel();
    active.current = new AbortController();
    return active.current.signal;
  }, [cancel]);
}
