import { useState, type FormEvent } from 'react';
import { useStaff, type Role } from '../../lib/staff';
import { useAdminData } from './useAdminData';

const roles = { ADMIN: '老闆', CASHIER: '外場收銀', KITCHEN: '廚房內場' };
interface Employee {
  id: number; username: string; displayName: string; role: Role; active: boolean; revision: number;
}
interface Entry {
  id: number; created_at: string; actor: string; action: string; target: string; detail: string;
}

export default function StaffPanel({ refreshId }: { refreshId: number }) {
  const { user } = useStaff();
  const { data, failed, error, saving, save } = useAdminData<{ users: Employee[]; events: Entry[] }>('staff', refreshId);
  const [edit, setEdit] = useState<Employee>();
  const [filter, setFilter] = useState('');
  const [notice, setNotice] = useState('');
  const events = data?.events.filter(event =>
    [event.actor, event.action, event.target, event.detail].some(field => field.toLowerCase().includes(filter.trim().toLowerCase()))
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const values = {
      username: fields.get('username'), displayName: fields.get('displayName'), role: fields.get('role'),
      password: fields.get('password') || undefined, active: fields.has('active'), revision: edit?.revision,
    };
    setNotice('');
    if (await save(edit ? 'patch' : 'post', edit ? 'staff/' + edit.id : 'staff', values)) {
      form.reset();
      setNotice(edit ? '已更新員工，原登入已撤銷' : '已建立員工');
      setEdit(undefined);
    }
  }

  return (
    <main className="max-w-7xl mx-auto p-4 lg:p-8 space-y-5 text-slate-800">
      {failed && <p role="alert">無法讀取最新員工資料，請按刷新。</p>}
      <div className="grid gap-5 lg:grid-cols-[1fr_2fr]">
        <form key={edit?.id ?? 0} onSubmit={submit} className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3 text-sm
          [&_label]:block [&_label]:font-medium [&_input:not([type=checkbox])]:w-full [&_input]:border [&_input]:rounded-lg [&_input]:p-2 [&_input]:border-slate-300">
          <h2 className="text-lg font-bold">{edit ? '編輯員工' : '新增員工'}</h2>
          <label>員工帳號<input name="username" defaultValue={edit?.username} readOnly={!!edit} required
            autoComplete="off" minLength={3} maxLength={50} placeholder="3 至 50 個英數字或 - _ ." /></label>
          <label>員工姓名<input name="displayName" defaultValue={edit?.displayName} maxLength={50} required /></label>
          <label>員工職務<select name="role" className="w-full border border-slate-300 p-2 rounded-lg" defaultValue={edit?.role ?? 'CASHIER'}>
            {Object.entries(roles).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <label>{edit ? '重設密碼' : '登入密碼'}<input name="password" type="password" autoComplete="new-password" minLength={8}
            required={!edit} placeholder={edit ? '不變更請留空' : '至少 8 字，最多 72 位元組'} /></label>
          {edit && <>
            <label><input name="active" type="checkbox" defaultChecked={edit.active} /> 啟用帳號</label>
            <p className="text-amber-800">儲存將登出此員工的所有工作台。停用或調職前請先交班。</p>
          </>}
          {error && <p role="alert" className="text-rose-700">{error}</p>}
          {notice && <p role="status" className="text-emerald-700">{notice}</p>}
          <button disabled={saving || !data || failed} className="rounded-lg bg-indigo-600 text-white px-4 py-2 font-bold disabled:opacity-50">
            {edit ? '儲存員工' : '建立員工'}
          </button>
          {edit && <button type="button" disabled={saving} onClick={() => setEdit(undefined)} className="ml-3">取消編輯</button>}
        </form>
        <section className="bg-white rounded-2xl border border-slate-200 p-5">
          <h2 className="text-lg font-bold mb-3">員工名冊 · {data?.users.length ?? '…'}</h2>
          {data?.users.map(row => (
            <div key={row.id} className="flex flex-wrap items-center gap-3 py-3 border-t border-slate-100 text-sm">
              <div className="flex-1 break-all"><strong>{row.displayName}</strong><p className="text-slate-500">{row.username}</p></div>
              <span>{roles[row.role]}</span>
              <span className={row.active ? 'text-emerald-700' : 'text-rose-700'}>{row.active ? '啟用' : '已停用'}</span>
              {row.id === user.id ? <span>本人</span> : (
                <button aria-label={'編輯 ' + row.username} disabled={saving} className="text-indigo-700 p-2 rounded-lg bg-indigo-50"
                  onClick={() => { setNotice(''); setEdit(row); }}>編輯</button>
              )}
            </div>
          ))}
        </section>
      </div>
      <section className="p-5 bg-white border border-slate-200 rounded-2xl">
        <div className="flex flex-wrap justify-between gap-3 items-center">
          <h2 className="font-bold text-lg">操作紀錄 · 最近 100 筆</h2>
          <input aria-label="搜尋操作紀錄" className="border rounded-lg border-slate-300 p-2" placeholder="搜尋帳號、操作或單號"
            value={filter} onChange={e => setFilter(e.target.value)} />
        </div>
        {events?.map(entry => (
          <div key={entry.id} className="grid gap-2 mt-3 pt-3 border-t border-slate-100 text-sm md:grid-cols-[11rem_1fr_1fr_1fr_3fr] break-words">
            <time className="text-slate-500">{new Date(entry.created_at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}</time>
            <b>{entry.actor}</b><span>{entry.action}</span><span>{entry.target}</span><span>{entry.detail}</span>
          </div>
        ))}
        {!events?.length && <p className="py-4 text-slate-500">目前沒有符合的操作紀錄。</p>}
      </section>
    </main>
  );
}
