import { useState } from 'react';
import axios from 'axios';
import { Layers3, ListFilter, Pencil, Trash2, Utensils } from 'lucide-react';
import { useStaff } from '../../lib/staff';
import { groupRule } from '../../lib/menu';
import type { Category, MenuData, ModifierGroup } from '../../types';
import ItemManager from './ItemManager';
import './menu.css';

// 菜單子頁的名稱與圖示。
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

/** 以 menu 編輯分類、選項和餐點，成功時用 refresh 重讀並由 toast 提示。 */
export default function MenuManager({ menu, refresh, toast }: ManagerProps) {
  const { api } = useStaff(); // 攜帶管理員登入身分的請求用戶端。
  const [tab, setTab] = useState(0); // 目前選擇的管理子頁。
  const [busy, setBusy] = useState(false); // 寫入尚未完成時禁止重複提交。
  const [error, setError] = useState(''); // 顯示後端拒絕儲存的原因。
  /**
   * 集中處理菜單寫入、錯誤回饋與重新整理。
   * @param path 管理 API 路徑
   * @param method 建立或更新所需的 HTTP 動詞
   * @param data 待寫入的欄位
   * @param message 成功時顯示的文字
   */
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
      // 優先採用 API 回傳的可讀錯誤。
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
        {tabs.map(/* 依頁籤設定建立按鈕 */ ({ label, icon: Icon }, i) => (
          <button key={label} aria-pressed={tab === i} disabled={busy}
            onClick={/* 切頁並清除舊錯誤 */ () => {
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

/** 從 menu 顯示各分類使用情形，透過 save 維護分類。 */
function Categories({ menu, save }: EditorProps) {
  const [edit, setEdit] = useState<Category | null>(null); // 正在編輯的原分類。
  const [name, setName] = useState(''); // 分類名稱草稿。
  const [sort, setSort] = useState('1'); // 分類顯示順序的輸入值。
  /**
   * 將選取的分類帶入表單或清空欄位。
   * @param cat 目標分類，null 代表新增
   */
  function select(cat: Category | null) {
    setEdit(cat);
    setName(cat?.name ?? '');
    setSort(String(cat?.sort_order ?? 1));
    window.scrollTo({ top: 0 });
  }
  return (
    <>
      <form className="panel space-y-4" onSubmit={/* 新增或修改分類 */ async event => {
        event.preventDefault();
        // 分類寫入成功後才清空欄位。
        const ok = await save(edit ? 'categories/' + edit.id : 'categories', edit ? 'patch' : 'post',
          { name, sortOrder: Number(sort) }, '分類已儲存');
        if (ok) {
          select(null);
        }
      }}>
        <h2>{edit ? '編輯分類' : '建立分類'}</h2>
        <label>分類名稱<input required maxLength={50} value={name} placeholder="例如：季節限定"
          onChange={/* 更新分類名稱 */ e => setName(e.target.value)} /></label>
        <label>排列順序<input type="number" min={0} max={9999} required value={sort}
          onChange={/* 保留排序輸入 */ e => setSort(e.target.value)} /></label>
        <p className="hint">數字小的分類優先顯示，同順位依建立順序排列。</p>
        <div className="flex gap-2">
          {edit && <button type="button" className="secondary" onClick={/* 取消分類編輯 */ () => select(null)}>取消</button>}
          <button className="primary flex-1">{edit ? '儲存分類' : '新增分類'}</button>
        </div>
      </form>
      <section className="panel divide-y divide-slate-100">
        <h2 className="pb-3">顧客瀏覽順序</h2>
        {menu.categories.map(/* 顯示分類使用數 */ cat => {
          // 包含停售品項的使用數，用來判斷分類能否移除。
          const count = menu.items.filter(/* 找出此分類的品項 */ item => item.category_id === cat.id).length;
          return (
            <div key={cat.id} className="flex flex-wrap items-center gap-2 py-3">
              <span className="rounded-lg bg-slate-100 px-3 py-1 font-mono">{cat.sort_order}</span>
              <b className="flex-1 break-all">{cat.name}</b>
              <span className="hint">{count} 道餐點</span>
              <button className="secondary" aria-label={'編輯分類 ' + cat.name}
                onClick={/* 編輯目前分類 */ () => select(cat)}><Pencil size={16} /></button>
              <button className="danger" disabled={!!count} aria-label={'刪除分類 ' + cat.name}
                title={count ? '請先移走此分類所有餐點' : '刪除空分類'}
                onClick={/* 確認後刪除空分類 */ async () => {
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

/** 建立空白且可供應的客製選項草稿。 */
const emptyChoice = () => ({ name: '', price: '0', available: true, id: '' });

/** 用 menu 檢查群組關聯並透過 save 提交規格變更。 */
function Groups({ menu, save }: EditorProps) {
  // 目前群組及其版本，避免覆蓋其他人的調整。
  const [edit, setEdit] = useState<ModifierGroup | null>(null);
  const [name, setName] = useState(''); // 客製群組顯示名稱。
  const [min, setMin] = useState('1'); // 顧客必須選取的最少數量。
  const [max, setMax] = useState('1'); // 每份餐點允許選取的上限。
  const [choices, setChoices] = useState([emptyChoice()]); // 可增刪的規格選項草稿。
  /**
   * 保留其他選項，僅覆蓋正在編輯的欄位。
   * @param index 選項在草稿中的位置
   * @param patch 需要替換的名稱、加價或供應狀態
   */
  const update = (index: number, patch: Partial<ReturnType<typeof emptyChoice>>) =>
    setChoices(choices.map(/* 複製被修改的選項 */ (c, i) => i === index ? { ...c, ...patch } : c));

  /**
   * 初始化群組編輯欄位，價格先轉成可編輯字串。
   * @param g 待編輯群組或代表新增的 null
   */
  function select(g: ModifierGroup | null) {
    setEdit(g);
    setName(g?.name ?? '');
    setMin(String(g?.min ?? 1));
    setMax(String(g?.max ?? 1));
    setChoices(g ? g.choices.map(/* 保留識別碼並轉換價格格式 */ c => ({ ...c, price: String(c.price) })) : [emptyChoice()]);
    window.scrollTo({ top: 0 });
  }

  return (
    <>
      <form className="panel space-y-4" onSubmit={/* 驗證選項並寫入群組 */ async event => {
        event.preventDefault();
        // 將表單文字轉回數字後要送出的群組設定。
        const body = {
          name, min: Number(min), max: Number(max), revision: edit?.revision,
          choices: choices.map(/* 將加價文字轉成數字 */ c => ({ ...c, price: Number(c.price) })),
        };
        // 群組建立或更新是否成功。
        const ok = await save(edit ? 'groups/' + edit.id : 'groups', edit ? 'put' : 'post', body, '客製群組已儲存');
        if (ok) {
          select(null);
        }
      }}>
        <h2>{edit ? '編輯共用群組' : '新增共用群組'}</h2>
        <label>群組名稱<input value={name} onChange={/* 更新群組名稱 */ e => setName(e.target.value)}
          required maxLength={50} placeholder="例如：熟度、甜度、加料" /></label>
        <div className="grid grid-cols-2 gap-3">
          <label>最少選幾項<input type="number" required min={0} max={choices.length} value={min}
            onChange={/* 更新最低選取數 */ e => setMin(e.target.value)} /></label>
          <label>最多選幾項<input type="number" required min={Math.max(1, Number(min))} max={choices.length}
            value={max} onChange={/* 更新最高選取數 */ e => setMax(e.target.value)} /></label>
        </div>
        <p className="hint">最少 0 項代表選填，最多 1 項代表單選。加價以每份計算。</p>
        <div className="space-y-2">
          <div className="grid grid-cols-[1fr_74px_34px_32px] gap-2 text-xs font-bold text-slate-500">
            <span>選項名稱</span><span>加價 NT$</span><span>供應</span>
          </div>
          {choices.map(/* 顯示可編輯的選項列 */ (c, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_74px_34px_32px] items-center gap-2">
              <input aria-label={`選項名稱 ${i + 1}`} required maxLength={50} value={c.name}
                onChange={/* 更新該列名稱 */ e => update(i, { name: e.target.value })} />
              <input aria-label={`選項加價 ${i + 1}`} type="number" required min={0} step="0.01" value={c.price}
                onChange={/* 更新該列加價 */ e => update(i, { price: e.target.value })} />
              <input aria-label={`供應選項 ${i + 1}`} className="mx-auto" type="checkbox" checked={c.available}
                onChange={/* 切換該選項供應狀態 */ e => update(i, { available: e.target.checked })} />
              <button type="button" className="text-rose-600" disabled={choices.length === 1} aria-label={`移除選項 ${i + 1}`}
                onClick={/* 移除選項列 */ () => setChoices(choices.filter(/* 保留其餘位置 */ (_, index) => index !== i))}><Trash2 size={16} /></button>
            </div>
          ))}
        </div>
        <button type="button" disabled={choices.length >= 24} className="secondary w-full"
          onClick={/* 追加空白選項 */ () => setChoices([...choices, emptyChoice()])}>新增選項</button>
        {choices.filter(/* 只計目前可供應的項目 */ c => c.available).length < Number(min) && (
          <p className="rounded-lg bg-amber-50 p-2 text-amber-900">供應的選項不足，套用的餐點將暫停點購。</p>
        )}
        <div className="flex gap-2">
          {edit && <button type="button" className="secondary" onClick={/* 重設群組表單 */ () => select(null)}>取消</button>}
          <button className="primary flex-1">{edit ? '儲存群組' : '建立群組'}</button>
        </div>
      </form>
      <section className="panel divide-y divide-slate-100">
        <div className="pb-4">
          <h2>客製選項庫</h2>
          <p className="hint mt-1">建立後到「餐點管理」勾選套用。修改群組會同步更新所有使用它的餐點。</p>
        </div>
        {!menu.groups.length && <p className="py-8 text-center text-slate-500">尚未建立群組</p>}
        {menu.groups.map(/* 列出各群組及關聯餐點 */ group => {
          // 仍使用此群組的餐點，解除關聯後才能刪除。
          const linked = menu.items.filter(/* 判斷品項是否綁定該群組 */ item => item.groupIds.includes(group.id));
          return (
            <article key={group.id} className="space-y-3 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="break-all text-base font-bold">{group.name}</h3>
                <span className="mr-auto text-xs font-bold text-indigo-700">{groupRule(group)}</span>
                <button className="secondary" aria-label={'編輯群組 ' + group.name}
                  onClick={/* 套用此群組作為草稿 */ () => select(group)}>編輯</button>
                <button className="danger" disabled={!!linked.length} aria-label={'刪除群組 ' + group.name}
                  title={linked.length ? '請先從所有餐點解除套用' : '刪除此群組'}
                  onClick={/* 確認後移除未使用的群組 */ async () => {
                    if (confirm(`確定刪除「${group.name}」？`) && await save('groups/' + group.id, 'delete', {}, '群組已刪除')) {
                      select(null);
                    }
                  }}><Trash2 size={16} /></button>
              </div>
              <div className="flex flex-wrap gap-2">
                {group.choices.map(/* 列出選項與加價 */ c => <span key={c.id}
                  className={`rounded-lg px-2 py-1 text-xs ${c.available ? 'bg-indigo-50 text-indigo-800' : 'bg-rose-50 text-rose-700'}`}>
                  {c.name}{c.price > 0 && ` +$${c.price}`}{!c.available && '・停售'}
                </span>)}
              </div>
              <p className="hint break-words">{linked.length ? '套用於 ' + linked.map(/* 取出餐點名供提示使用 */ item => item.name).join('、') : '尚未套用至餐點'}</p>
            </article>
          );
        })}
      </section>
    </>
  );
}
