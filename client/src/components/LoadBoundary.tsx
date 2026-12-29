import { Component, Suspense, type ReactNode } from 'react';

interface Props {
  label: string;
  className: string;
  children: ReactNode;
}

export default class LoadBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  /** 子樹渲染或動態載入失敗時，切換至錯誤提示畫面。 */
  static getDerivedStateFromError() {
    return { failed: true };
  }

  /** 依載入狀態顯示子頁面、等待提示或重試入口。 */
  render() {
    const { label, className, children } = this.props; // 提示用的頁名、外層樣式與待載入內容。
    // 載入中和失敗畫面共用的置中版面。
    const layout = `grid place-content-center text-center text-sm text-slate-600 ${className}`;
    if (this.state.failed) {
      // 新版部署後舊檔案可能已失效，保留目前網址與桌次，由使用者決定何時重載。
      return (
        <div role="alert" className={layout}>
          <p>{label}暫時無法顯示，請確認連線後重試。</p>
          <button type="button" className="mt-3 font-bold text-indigo-700 underline"
            onClick={/* 重新下載本頁與相依檔 */ () => window.location.reload()}>
            重新載入頁面
          </button>
        </div>
      );
    }
    return (
      <Suspense fallback={<p role="status" className={layout}>正在載入{label}…</p>}>
        {children}
      </Suspense>
    );
  }
}
