import { Component, Suspense, type ReactNode } from 'react';

interface Props {
  label: string;
  className: string;
  children: ReactNode;
}

export default class LoadBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { label, className, children } = this.props;
    const layout = `grid place-content-center text-center text-sm text-slate-600 ${className}`;
    if (this.state.failed) {
      // 新版部署後舊檔案可能已失效，保留目前網址與桌次，由使用者決定何時重載。
      return (
        <div role="alert" className={layout}>
          <p>{label}暫時無法顯示，請確認連線後重試。</p>
          <button type="button" className="mt-3 font-bold text-indigo-700 underline"
            onClick={() => window.location.reload()}>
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
