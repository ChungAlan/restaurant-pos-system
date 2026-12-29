import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import { BarChart3, ChefHat, Receipt } from 'lucide-react';
import { createSocket } from '../lib/socket';
import { StaffContext, type Role, type StaffSession } from '../lib/staff';

// 每種職務對應的登入頁標題、圖示與提示。
const portals = {
  KITCHEN: { title: '廚房內場', description: '接收新訂單、開始製作與通知外場出餐', icon: ChefHat },
  CASHIER: { title: '外場收銀', description: '查看桌況、確認送餐、合併結帳與清桌', icon: Receipt },
  ADMIN: { title: '老闆管理後台', description: '查詢營運報表、收銀紀錄與管理菜單', icon: BarChart3 },
};

interface GateProps {
  role: Role;
  children: ReactNode;
  demo?: boolean;
}

/** 依 role 驗證工作台身分，登入後顯示 children，demo 控制展示模式。 */
export default function StaffGate({ role, children, demo }: GateProps) {
  const [session, setSession] = useState<StaffSession | null>(null); // 通過驗證的員工與當次登入識別碼。
  const [checking, setChecking] = useState(true); // 首次核對 Cookie 期間先隱藏登入表單。
  const [submitting, setSubmitting] = useState(false); // 避免登入請求尚未完成就重送。
  const [message, setMessage] = useState(''); // 顯示登入失敗或被登出的原因。
  const portal = portals[role]; // 這個職務的登入頁設定。
  const Icon = portal.icon; // 目前工作台的識別圖示。

  // 進入或切換工作台時檢查原登入。
  useEffect(() => {
    const controller = new AbortController(); // 切換職務或離開頁面時取消舊的驗證請求。
    /** 用登入 Cookie 還原工作台，忽略已離開頁面的回應。 */
    async function restore() {
      try {
        // 伺服器確認仍然有效的登入資料。
        const { data } = await axios.get<StaffSession>('/api/auth/me', {
          headers: { 'X-Staff-Role': role }, signal: controller.signal,
        });
        if (!controller.signal.aborted && data.user.role === role) {
          setSession(data);
        }
      } catch (error) {
        if (!controller.signal.aborted && (!axios.isAxiosError(error) || error.response?.status !== 401)) {
          setMessage('無法確認登入狀態，請檢查服務連線');
        }
      } finally {
        if (!controller.signal.aborted) {
          setChecking(false);
        }
      }
    }
    void restore();
    // 停止過期的身分查詢。
    return () => controller.abort();
  }, [role]);

  /**
   * 清除前端登入狀態並回到登入表單。
   * @param reason 顯示給員工的登出原因
   */
  const endSession = useCallback((reason: string) => {
    setSession(null);
    setMessage(reason);
  }, []);

  /**
   * 提交目前工作台的帳密，等待回應時不重複送出。
   * @param event 登入表單的送出事件，從表單取得帳號與密碼
   */
  const login = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const form = new FormData(event.currentTarget); // 從本次送出的表單讀取帳號密碼。
    setSubmitting(true);
    setMessage('');
    try {
      // 登入成功後由伺服器簽發的工作台資料。
      const { data } = await axios.post<StaffSession>('/api/auth/login', {
        username: form.get('username'),
        password: form.get('password'),
      }, { headers: { 'X-Staff-Role': role } });
      if (data.user.role === role) {
        setSession(data);
      } else {
        setMessage('此帳號沒有該工作台的權限');
      }
    } catch (error) {
      setMessage(axios.isAxiosError(error) && error.response?.data?.message || '無法登入，請檢查連線後再試');
    } finally {
      setSubmitting(false);
    }
  };

  if (checking) {
    return <p className="min-h-screen grid place-items-center text-sm text-slate-500">確認登入狀態中…</p>;
  }
  if (session && session.user.role === role) {
    return (
      <Workspace key={session.sessionId} session={session} endSession={endSession}>
        {children}
      </Workspace>
    );
  }
  return (
    <main className="min-h-screen grid place-items-center bg-slate-100 p-4">
      <section className="w-full max-w-sm rounded-3xl bg-white shadow-sm border border-slate-200 p-6 space-y-5">
        <div className="flex justify-between items-center">
          <span className="p-3 rounded-2xl bg-slate-900 text-white"><Icon className="size-6" /></span>
          <Link to="/" className="text-xs text-slate-500 hover:underline">回首頁</Link>
        </div>
        <div>
          <h1 className="text-xl font-bold text-slate-900">{portal.title}登入</h1>
          <p className="text-sm text-slate-500 mt-1">
            {demo ? '請先登入收銀工作台，再於分屏中登入廚房。' : portal.description}
          </p>
        </div>
        <form onSubmit={login} className="space-y-4">
          <label className="block text-sm font-medium text-slate-700">
            帳號
            <input required name="username" autoComplete="username" maxLength={50}
              className="block mt-1.5 w-full rounded-xl border border-slate-300 px-3 py-2.5" />
          </label>
          <label className="block text-sm font-medium text-slate-700">
            密碼
            <input required name="password" type="password" autoComplete="current-password"
              className="block mt-1.5 w-full rounded-xl border border-slate-300 px-3 py-2.5" />
          </label>
          {message && <p role="alert" className="rounded-xl p-3 text-sm bg-rose-50 text-rose-700">{message}</p>}
          <button type="submit" disabled={submitting}
            className="w-full rounded-xl bg-slate-900 py-3 text-white font-bold disabled:opacity-60 hover:bg-slate-800">
            {submitting ? '驗證中…' : `登入${portal.title}`}
          </button>
        </form>
      </section>
    </main>
  );
}

/** 用 session 建立 API 和即時連線，供 children 共用，登入失效時呼叫 endSession。 */
function Workspace({ session, endSession, children }: {
  session: StaffSession;
  endSession: (reason: string) => void;
  children: ReactNode;
}) {
  const { user, sessionId } = session; // 員工身分與分頁綁定的登入識別碼。
  const [error, setError] = useState(''); // 員工主動登出但尚未收到確認時的提示。
  // 綁定這次登入的即時連線，換人後重新建立。
  const socket = useMemo(/* 依登入資料建立連線 */ () => createSocket({ role: user.role, sessionId }), [sessionId, user.role]);
  /** 讓工作台顯示統一的重新登入提示。 */
  const expire = useCallback(() => endSession('此工作台已登出或登入已到期，請重新登入'), [endSession]);
  // 登入期間共用且附帶角色識別的 HTTP 用戶端。
  const api = useMemo(/* 為此登入設定驗證失敗處理 */ () => {
    // Cookie 由瀏覽器保管。請求另附本頁登入編號，避免換班後舊畫面沿用新同事的身分。
    const client = axios.create({ headers: { 'X-Staff-Role': user.role, 'X-Staff-Session': sessionId } });
    // 攔截被拒絕的工作台請求。
    client.interceptors.response.use(undefined, (err) => {
      if (err.response?.status === 401 || err.response?.status === 403) {
        expire();
      }
      return Promise.reject(err);
    });
    return client;
  }, [sessionId, user.role, expire]);

  // 登入期間才接收撤銷通知。
  useEffect(() => {
    /**
     * 區分主動撤銷登入和暫時斷線。
     * @param reason Socket.IO 提供的斷線原因
     */
    const onDisconnect = (reason: string) => {
      if (reason === 'io server disconnect') {
        expire();
      }
    };
    /**
     * 辨識握手時的登入失效，保留一般連線錯誤的重試機會。
     * @param err 連線失敗物件，可能附有伺服器狀態碼
     */
    const onError = (err: Error & { data?: { status?: number } }) => {
      if (err.data?.status === 401) {
        expire();
      }
    };
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onError);
    socket.connect();
    // 卸載時移除訂閱並斷線。
    return () => {
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onError);
      socket.disconnect();
    };
  }, [socket, expire]);

  /** 待伺服器確認登出後清除畫面，失敗時讓員工重試。 */
  const logout = async () => {
    try {
      await api.post('/api/auth/logout');
      endSession('');
    } catch {
      setError('尚未確認登出，請檢查連線後重試。');
    }
  };

  return (
    <StaffContext.Provider value={{ api, socket, user, logout }}>
      {error && <p role="alert" className="bg-rose-50 text-rose-700 p-3 text-sm">{error}</p>}
      {children}
    </StaffContext.Provider>
  );
}
