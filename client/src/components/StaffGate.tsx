import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import { BarChart3, ChefHat, Receipt } from 'lucide-react';
import { createSocket } from '../lib/socket';
import { StaffContext, type Role, type StaffSession } from '../lib/staff';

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

export default function StaffGate({ role, children, demo }: GateProps) {
  const [session, setSession] = useState<StaffSession | null>(null);
  const [checking, setChecking] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState('');
  const portal = portals[role];
  const Icon = portal.icon;

  useEffect(() => {
    const controller = new AbortController();
    async function restore() {
      try {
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
    return () => controller.abort();
  }, [role]);

  const endSession = useCallback((reason: string) => {
    setSession(null);
    setMessage(reason);
  }, []);

  const login = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const form = new FormData(event.currentTarget);
    setSubmitting(true);
    setMessage('');
    try {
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

function Workspace({ session, endSession, children }: {
  session: StaffSession;
  endSession: (reason: string) => void;
  children: ReactNode;
}) {
  const { user, sessionId } = session;
  const [error, setError] = useState('');
  const socket = useMemo(() => createSocket({ role: user.role, sessionId }), [sessionId, user.role]);
  const expire = useCallback(() => endSession('此工作台已登出或登入已到期，請重新登入'), [endSession]);
  const api = useMemo(() => {
    // Cookie 由瀏覽器保管。另附本頁的登入識別碼，避免換班後舊畫面沿用新同事的身分。
    const client = axios.create({ headers: { 'X-Staff-Role': user.role, 'X-Staff-Session': sessionId } });
    client.interceptors.response.use(undefined, (err) => {
      if (err.response?.status === 401 || err.response?.status === 403) {
        expire();
      }
      return Promise.reject(err);
    });
    return client;
  }, [sessionId, user.role, expire]);

  useEffect(() => {
    const onDisconnect = (reason: string) => {
      if (reason === 'io server disconnect') {
        expire();
      }
    };
    const onError = (err: Error & { data?: { status?: number } }) => {
      if (err.data?.status === 401) {
        expire();
      }
    };
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onError);
    socket.connect();
    return () => {
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onError);
      socket.disconnect();
    };
  }, [socket, expire]);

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
