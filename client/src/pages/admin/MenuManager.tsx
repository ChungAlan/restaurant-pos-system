import { useState } from 'react';
import axios from 'axios';
import { Layers3, ListFilter, Pencil, Trash2, Utensils } from 'lucide-react';
import { useStaff } from '../../lib/staff';
import { groupRule } from '../../lib/menu';
import type { Category, MenuData, ModifierGroup } from '../../types';
import ItemManager from './ItemManager';
import './menu.css';

const tabs = [
  { label: '餐點管理', icon: Utensils },
  { label: '分類管理', icon: ListFilter },
  { label: '客製群組', icon: Layers3 },
];

interface ManagerProps {
  menu: MenuData;
  refresh: () => Promise<void>;
  toast: (message: string) => void;
}

export interface EditorProps {
  menu: MenuData;
  save: (path: string, method: 'post' | 'put' | 'patch' | 'delete', data: object, message: string) => Promise<boolean>;
}

export default function MenuManager({ menu, refresh, toast }: ManagerProps) {
  const { api } = useStaff();
  const [tab, setTab] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save: EditorProps['save'] = async (path, method, data, message) => {
    if (busy) {
      return false;
    }
    setBusy(true);
    setError('');
    try {
      await api.request({ url: '/api/admin/' + path, method, data });
      await refresh();
      toast(message);
      return true;
    } catch (err) {
      const reason = axios.isAxiosError(err) && err.response?.data?.message;
      setError(reason || '儲存失敗，請核對菜單後重試');
      await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="catalog mx-auto w-full max-w-7xl space-y-4 px-3 py-5 sm:px-6">
      <nav aria-label="管理項目" className="flex flex-wrap gap-1">
        {tabs.map(({ label, icon: Icon }, i) => (
          <button key={label} aria-pressed={tab === i} disabled={busy}
            onClick={() => {
              setTab(i);
              setError('');
            }}
            className={i === tab ? 'primary' : 'secondary'}>
            <Icon size={16} />{label}
          </button>
        ))}
      </nav>
      {error && <p role="alert" className="sticky top-2 z-10 rounded-xl bg-rose-100 p-3 font-semibold text-rose-800">{error}</p>}
      <fieldset disabled={busy} className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(360px,2fr)_3fr]">
        {tab === 0 && <ItemManager menu={menu} save={save} />}
        {tab === 1 && <Categories menu={menu} save={save} />}
        {tab === 2 && <Groups menu={menu} save={save} />}
      </fieldset>
    </main>
  );
}

function Categories({ menu, save }: EditorProps) {
  const [edit, setEdit] = useState<Category | null>(null);
  const [name, setName] = useState('');
  const [sort, setSort] = useState('1');
  function select(cat: Category | null) {
    setEdit(cat);
    setName(cat?.name ?? '');
    setSort(String(cat?.sort_order ?? 1));
    window.scrollTo({ top: 0 });
  }
  return (
    <>
      <form className="panel space-y-4" onSubmit={async event => {
        event.preventDefault();
        const ok = await save(edit ? 'categories/' + edit.id : 'categories', edit ? 'patch' : 'post',
          { name, sortOrder: Number(sort) }, '分類已儲存');
        if (ok) {
          select(null);
        }
      }}>
        <h2>{edit ? '編輯分類' : '建立分類'}</h2>
        <label>分類名稱<input required maxLength={50} value={name} placeholder="例如：季節限定"
          onChange={e => setName(e.target.value)} /></label>
        <label>排列順序<input type="number" min={0} max={9999} required value={sort}
          onChange={e => setSort(e.target.value)} /></label>
        <p className="hint">數字小的分類優先顯示，同順位依建立順序排列。</p>
        <div className="flex gap-2">
          {edit && <button type="button" className="secondary" onClick={() => select(null)}>取消</button>}
          <button className="primary flex-1">{edit ? '儲存分類' : '新增分類'}</button>
        </div>
      </form>
      <section className="panel divide-y divide-slate-100">
        <h2 className="pb-3">顧客瀏覽順序</h2>
        {menu.categories.map(cat => {
          const count = menu.items.filter(item => item.category_id === cat.id).length;
          return (
            <div key={cat.id} className="flex flex-wrap items-center gap-2 py-3">
              <span className="rounded-lg bg-slate-100 px-3 py-1 font-mono">{cat.sort_order}</span>
              <b className="flex-1 break-all">{cat.name}</b>
              <span className="hint">{count} 道餐點</span>
              <button className="secondary" aria-label={'編輯分類 ' + cat.name} onClick={() => select(cat)}><Pencil size={16} /></button>
              <button className="danger" disabled={!!count} aria-label={'刪除分類 ' + cat.name}
                title={count ? '請先移走此分類所有餐點' : '刪除空分類'}
                onClick={async () => {
                  if (confirm(`確定刪除「${cat.name}」分類？`) && await save('categories/' + cat.id, 'delete', {}, '分類已刪除')) {
                    select(null);
                  }
                }}><Trash2 size={16} /></button>
            </div>
          );
        })}
      </section>
    </>
  );
}

const emptyChoice = () => ({ name: '', price: '0', available: true, id: '' });

function Groups({ menu, save }: EditorProps) {
  const [edit, setEdit] = useState<ModifierGroup | null>(null);
  const [name, setName] = useState('');
  const [min, setMin] = useState('1');
  const [max, setMax] = useState('1');
  const [choices, setChoices] = useState([emptyChoice()]);
  const update = (index: number, patch: Partial<ReturnType<typeof emptyChoice>>) =>
    setChoices(choices.map((c, i) => i === index ? { ...c, ...patch } : c));

  function select(g: ModifierGroup | null) {
    setEdit(g);
    setName(g?.name ?? '');
    setMin(String(g?.min ?? 1));
    setMax(String(g?.max ?? 1));
    setChoices(g ? g.choices.map(c => ({ ...c, price: String(c.price) })) : [emptyChoice()]);
    window.scrollTo({ top: 0 });
  }

  return (
    <>
      <form className="panel space-y-4" onSubmit={async event => {
        event.preventDefault();
        const body = {
          name, min: Number(min), max: Number(max), revision: edit?.revision,
          choices: choices.map(c => ({ ...c, price: Number(c.price) })),
        };
        const ok = await save(edit ? 'groups/' + edit.id : 'groups', edit ? 'put' : 'post', body, '客製群組已儲存');
        if (ok) {
          select(null);
        }
      }}>
        <h2>{edit ? '編輯共用群組' : '新增共用群組'}</h2>
        <label>群組名稱<input value={name} onChange={e => setName(e.target.value)}
          required maxLength={50} placeholder="例如：熟度、甜度、加料" /></label>
        <div className="grid grid-cols-2 gap-3">
          <label>最少選幾項<input type="number" required min={0} max={choices.length} value={min}
            onChange={e => setMin(e.target.value)} /></label>
          <label>最多選幾項<input type="number" required min={Math.max(1, Number(min))} max={choices.length}
            value={max} onChange={e => setMax(e.target.value)} /></label>
        </div>
        <p className="hint">最少 0 項代表選填，最多 1 項代表單選。加價以每份計算。</p>
        <div className="space-y-2">
          <div className="grid grid-cols-[1fr_74px_34px_32px] gap-2 text-xs font-bold text-slate-500">
            <span>選項名稱</span><span>加價 NT$</span><span>供應</span>
          </div>
          {choices.map((c, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_74px_34px_32px] items-center gap-2">
              <input aria-label={`選項名稱 ${i + 1}`} required maxLength={50} value={c.name}
                onChange={e => update(i, { name: e.target.value })} />
              <input aria-label={`選項加價 ${i + 1}`} type="number" required min={0} step="0.01" value={c.price}
                onChange={e => update(i, { price: e.target.value })} />
              <input aria-label={`供應選項 ${i + 1}`} className="mx-auto" type="checkbox" checked={c.available}
                onChange={e => update(i, { available: e.target.checked })} />
              <button type="button" className="text-rose-600" disabled={choices.length === 1} aria-label={`移除選項 ${i + 1}`}
                onClick={() => setChoices(choices.filter((_, index) => index !== i))}><Trash2 size={16} /></button>
            </div>
          ))}
        </div>
        <button type="button" disabled={choices.length >= 24} className="secondary w-full"
          onClick={() => setChoices([...choices, emptyChoice()])}>新增選項</button>
        {choices.filter(c => c.available).length < Number(min) && (
          <p className="rounded-lg bg-amber-50 p-2 text-amber-900">供應的選項不足，套用的餐點將暫停點購。</p>
        )}
        <div className="flex gap-2">
          {edit && <button type="button" className="secondary" onClick={() => select(null)}>取消</button>}
          <button className="primary flex-1">{edit ? '儲存群組' : '建立群組'}</button>
        </div>
      </form>
      <section className="panel divide-y divide-slate-100">
        <div className="pb-4">
          <h2>客製選項庫</h2>
          <p className="hint mt-1">建立後到「餐點管理」勾選套用。修改群組會同步更新所有使用它的餐點。</p>
        </div>
        {!menu.groups.length && <p className="py-8 text-center text-slate-500">尚未建立群組</p>}
        {menu.groups.map(group => {
          const linked = menu.items.filter(item => item.groupIds.includes(group.id));
          return (
            <article key={group.id} className="space-y-3 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="break-all text-base font-bold">{group.name}</h3>
                <span className="mr-auto text-xs font-bold text-indigo-700">{groupRule(group)}</span>
                <button className="secondary" aria-label={'編輯群組 ' + group.name} onClick={() => select(group)}>編輯</button>
                <button className="danger" disabled={!!linked.length} aria-label={'刪除群組 ' + group.name}
                  title={linked.length ? '請先從所有餐點解除套用' : '刪除此群組'}
                  onClick={async () => {
                    if (confirm(`確定刪除「${group.name}」？`) && await save('groups/' + group.id, 'delete', {}, '群組已刪除')) {
                      select(null);
                    }
                  }}><Trash2 size={16} /></button>
              </div>
              <div className="flex flex-wrap gap-2">
                {group.choices.map(c => <span key={c.id}
                  className={`rounded-lg px-2 py-1 text-xs ${c.available ? 'bg-indigo-50 text-indigo-800' : 'bg-rose-50 text-rose-700'}`}>
                  {c.name}{c.price > 0 && ` +$${c.price}`}{!c.available && '・停售'}
                </span>)}
              </div>
              <p className="hint break-words">{linked.length ? '套用於 ' + linked.map(item => item.name).join('、') : '尚未套用至餐點'}</p>
            </article>
          );
        })}
      </section>
    </>
  );
}
