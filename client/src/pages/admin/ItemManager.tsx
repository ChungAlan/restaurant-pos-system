import { useRef, useState } from 'react';
import { ImagePlus, Pencil, Plus, Search, Utensils } from 'lucide-react';
import { groupRule, matchesMenu, stationLabels, stations } from '../../lib/menu';
import type { MenuItem } from '../../types';
import type { EditorProps } from './MenuManager';

interface ItemFormProps extends EditorProps {
  editing: MenuItem | null;
  close: () => void;
}

/** 用 menu 的分類及規格編輯 editing 餐點，經 save 儲存，close 關閉表單。 */
function ItemForm({ menu, editing, save, close }: ItemFormProps) {
  // 餐點要歸屬的分類編號。
  const [category, setCategory] = useState(editing?.category_id ?? menu.categories[0]?.id);
  const [tags, setTags] = useState(editing?.tags.join('、') ?? ''); // 尚未拆分的標籤輸入文字。
  // 這道餐點勾選的客製群組編號。
  const [groups, setGroups] = useState<number[]>(editing?.groupIds ?? []);
  const [photo, setPhoto] = useState<string | null>(); // 新照片內容，null 表示移除，未指定則沿用原圖。
  const [reading, setReading] = useState(false); // 檔案讀取完成前避免送出不完整照片。
  const [fileError, setFileError] = useState(''); // 檔案過大、格式不符或讀取失敗時的提示。
  const file = useRef<HTMLInputElement>(null); // 可重設的檔案選擇欄位。
  const image = photo === undefined ? editing?.image_url : photo; // 表單目前顯示的預覽圖。
  // 清除空白後供儲存的標籤清單。
  const tagList = [...new Set(tags.split(/[,，、]/).map(/* 清理個別標籤空格 */ tag => tag.trim()).filter(Boolean))];
  // 從其他品項收集尚未套用的標籤。
  const suggestions = [...new Set(menu.items.flatMap(/* 展開各品項的標籤 */ item => item.tags))].filter(/* 略過已選標籤 */ tag => !tagList.includes(tag));

  /**
   * 驗證所選圖片並讀取為預覽資料。
   * @param input 提供照片的檔案輸入框
   */
  function upload(input: HTMLInputElement) {
    const picture = input.files?.[0]; // 這次選取的第一個圖片檔。
    if (!picture) {
      return;
    }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(picture.type) || picture.size > 5 * 1024 * 1024) {
      input.value = '';
      setFileError('請選擇 5 MB 以內的 JPG、PNG 或 WebP');
      return;
    }
    const reader = new FileReader(); // 將本機圖片轉成可預覽字串的讀取器。
    setReading(true);
    setFileError('');
    reader.onload = /* 讀取成功後更新預覽 */ () => setPhoto(String(reader.result));
    reader.onerror = /* 提示重新選圖 */ () => setFileError('無法讀取照片，請重新選擇');
    reader.onloadend = /* 解除讀取中的限制 */ () => setReading(false);
    reader.readAsDataURL(picture);
  }

  return (
    <form className="panel space-y-4" onSubmit={/* 收集表單並驗證售價與庫存 */ async event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget); // 送出當下的餐點欄位。
      // 原始庫存欄位，空白和零代表不同供應狀態。
      const stock = data.get('stock') === '' ? null : Number(data.get('stock'));
      // 餐點定價、分類、照片、規格及編輯時的版本資訊。
      const body = {
        station: data.get('station'),
        name: data.get('name'), price: Number(data.get('price')), description: data.get('description'),
        categoryId: category, groupIds: groups, tags: tagList, photo, expectedRevision: editing?.revision,
        ...(editing && stock === editing.stock ? {} : { stock, expectedStock: editing?.stock }),
      };
      // 只有伺服器接受修改後才能重設表單。
      const ok = await save(editing ? 'menu/' + editing.id : 'menu', editing ? 'patch' : 'post',
        body, editing ? '餐點已儲存' : '新增餐點成功，顧客點餐頁將同步顯示');
      if (ok) {
        close();
      }
    }}>
      <h2 className="flex items-center gap-2">
        {editing ? <Pencil size={18} /> : <Plus size={18} />}
        {editing ? '編輯餐點' : '新增餐點品項'}
      </h2>
      <div className="flex items-center gap-3">
        <div className="grid size-20 shrink-0 place-items-center overflow-hidden rounded-xl bg-slate-100 text-slate-400">
          {image ? <img className="size-full object-cover" src={image} alt="照片預覽" /> : <ImagePlus />}
        </div>
        <div className="min-w-0 flex-1">
          <input aria-label="餐點照片" type="file" accept="image/png,image/jpeg,image/webp" disabled={reading}
            ref={file} onChange={/* 處理選取的圖片 */ event => upload(event.currentTarget)} />
          <p className="hint mt-1">JPG、PNG、WebP，最多 5 MB</p>
          {(image || fileError) && <button type="button" className="text-rose-600" disabled={reading}
          onClick={/* 清除照片與相關錯誤 */ () => {
            setPhoto(null);
            setFileError('');
            if (file.current) {
              file.current.value = '';
            }
          }}>移除照片</button>}
        </div>
      </div>
      {fileError && <p role="alert" className="text-rose-700">{fileError}</p>}
      <label>餐點分類
        <select aria-label="餐點分類" required value={category ?? ''}
          onChange={/* 記錄分類編號 */ e => setCategory(Number(e.target.value))}>
          {!menu.categories.some(/* 確認分類仍存在 */ c => c.id === category) && <option value="">請選擇分類</option>}
          {menu.categories.map(/* 建立分類選項 */ c => <option value={c.id} key={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label>廚房工作站
        <select name="station" aria-label="廚房工作站" defaultValue={editing?.station ?? 'HOT'}>
          {stations.map(/* 建立工作站選項 */ station => <option key={station} value={station}>{stationLabels[station]}</option>)}
        </select>
      </label>
      <label>餐點名稱<input name="name" required maxLength={100} defaultValue={editing?.name}
        placeholder="例如：松露野菇燉飯" /></label>
      <div className="grid grid-cols-2 gap-3">
        <label>售價（NT$）<input aria-label="售價" type="number" min={0} max="99999999.99" step="0.01"
          name="price" required placeholder="240" defaultValue={editing?.price} /></label>
        <label>限量庫存<input name="stock" type="number" min={0} max={2147483647} placeholder="不限量"
          defaultValue={editing?.stock ?? ''} /></label>
      </div>
      <label>餐點簡介<textarea name="description" rows={2} maxLength={255} placeholder="食材與風味描述..."
        defaultValue={editing?.description ?? ''} /></label>
      <label>餐點標籤<input value={tags} placeholder="用逗號分隔，例如 招牌、微辣"
        onChange={/* 保留編輯中的文字 */ e => setTags(e.target.value)} /></label>
      {!!suggestions.length && <div className="flex flex-wrap gap-2">
        {suggestions.slice(0, 8).map(/* 顯示可沿用的標籤 */ tag => <button key={tag} type="button" className="text-indigo-700"
          onClick={/* 把建議加入標籤清單 */ () => setTags([...tagList, tag].join('、'))}>＋{tag}</button>)}
      </div>}
      <div className="space-y-2">
        <h3 className="text-xs font-bold text-slate-600">套用客製群組</h3>
        {menu.groups.map(/* 顯示群組及勾選狀態 */ group => (
          <label key={group.id}>
            <input type="checkbox" aria-label={group.name} checked={groups.includes(group.id)} onChange={/* 依勾選結果增減群組 */ e =>
              setGroups(e.target.checked ? [...groups, group.id] : groups.filter(/* 移除取消勾選的編號 */ id => id !== group.id))} />
            <span className="flex-1 break-all">{group.name}</span><span>{groupRule(group)}</span>
          </label>
        ))}
        {!menu.groups.length && <p className="hint">先到「客製群組」設定選項，就能在這裡套用。</p>}
      </div>
      {!menu.categories.length && <p className="text-amber-800">請先到「分類管理」建立分類。</p>}
      <div className="flex gap-2">
        {editing && <button type="button" className="secondary" onClick={close}>取消編輯</button>}
        <button className="primary flex-1" disabled={reading || !!fileError || !menu.categories.length}>
          {editing ? '儲存餐點' : '上架新餐點'}
        </button>
      </div>
    </form>
  );
}

/** 用 menu 建立可搜尋的管理清單，透過 save 切換供應狀態或修改品項。 */
export default function ItemManager({ menu, save }: EditorProps) {
  const [editing, setEditing] = useState<MenuItem | null>(null); // 正在編輯的餐點，空值時顯示新增表單。
  const [version, setVersion] = useState(0); // 表單識別碼，切換品項時重建非受控欄位。
  const [search, setSearch] = useState(''); // 名稱、簡介或標籤的搜尋字串。
  const [category, setCategory] = useState(''); // 清單要顯示的餐點分類。
  const [state, setState] = useState(''); // 供應中、停售或售完等篩選條件。
  // 同時符合搜尋、分類和供應條件的品項。
  const items = menu.items.filter(/* 套用三項清單條件 */ item => matchesMenu(item, search) && (!category || item.category_id === Number(category))
    && (!state || state === (!item.is_available ? 'hidden' : item.stock === 0 || item.kitchen_sold_out ? 'sold' : 'active')));

  /**
   * 切換餐點並重建表單，避免上一道的輸入殘留。
   * @param item 待編輯的餐點，傳入 null 代表新增
   */
  function select(item: MenuItem | null) {
    setEditing(item);
    // 更新表單識別碼。
    setVersion(n => n + 1);
    window.scrollTo({ top: 0 });
  }

  return (
    <>
      <ItemForm key={version} menu={menu} save={save} editing={editing} close={/* 結束本次編輯 */ () => select(null)} />
      <section className="panel space-y-4">
        <div className="flex items-center justify-between">
          <h2>菜單一覽 <span className="text-sm text-slate-400">{items.length} / {menu.items.length}</span></h2>
          <span className="hint">編輯可調整價格與庫存</span>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[2fr_1fr_1fr]">
          <div className="relative col-span-2 sm:col-span-1">
            <Search className="absolute top-3 left-3 text-slate-400" size={16} />
            <input style={{ paddingLeft: 36 }} aria-label="搜尋餐點" placeholder="名稱、簡介或標籤"
              type="search" value={search} onChange={/* 更新搜尋字串 */ e => setSearch(e.target.value)} />
          </div>
          <select aria-label="篩選分類" value={category} onChange={/* 變更分類篩選 */ e => setCategory(e.target.value)}>
            <option value="">全部分類</option>
            {menu.categories.map(/* 列出所有分類 */ cat => <option key={cat.id} value={cat.id}>{cat.name}</option>)}
          </select>
          <select aria-label="篩選供應狀態" value={state} onChange={/* 切換供應狀態篩選 */ e => setState(e.target.value)}>
            <option value="">全部狀態</option>
            <option value="active">供應中</option>
            <option value="sold">已售完</option>
            <option value="hidden">已停售</option>
          </select>
        </div>
        <div className="divide-y divide-slate-100">
          {!items.length && <p className="p-8 text-center text-slate-500">沒有符合條件的餐點</p>}
          {items.map(/* 產生餐點管理卡片 */ item => (
            <article key={item.id} className="flex flex-wrap items-center gap-3 py-4">
              <div className="grid size-14 place-items-center overflow-hidden rounded-xl bg-slate-100 text-slate-400">
                {item.image_url ? <img className="size-full object-cover" loading="lazy" src={item.image_url} alt="" /> : <Utensils size={20} />}
              </div>
              <div className="min-w-36 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <b className="break-all">{item.name}</b>
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">{stationLabels[item.station]}</span>
                  <span className={`text-xs font-bold ${item.is_available && item.stock !== 0 && !item.kitchen_sold_out ? 'text-emerald-700' : 'text-rose-700'}`}>
                    {!item.is_available ? '已停售' : item.kitchen_sold_out ? '廚房暫停供應' : item.stock === 0 ? '已售完' : '供應中'}
                  </span>
                </div>
                <p className="hint">{menu.categories.find(/* 查詢所屬分類名稱 */ c => c.id === item.category_id)?.name} · NT$ {item.price} · {item.stock === null ? '不限量' : `剩 ${item.stock} 份`}</p>
                <p className="hint break-words">
                  {[...item.tags.map(/* 為標籤加上井號 */ tag => '#' + tag), ...item.groupIds.map(/* 將群組編號換成名稱 */ id => menu.groups.find(/* 按代號比對群組 */ g => g.id === id)?.name)].join(' ・ ')}
                </p>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <button className="secondary" aria-label={'編輯餐點 ' + item.name}
                  onClick={/* 載入此餐點編輯 */ () => select(item)}>編輯</button>
                <button className={item.is_available ? 'danger' : 'primary'}
                  aria-label={(item.is_available ? '下架 ' : '重新上架 ') + item.name}
                  onClick={/* 切換餐點上架狀態 */ async () => {
                    // 切換上架狀態的儲存結果。
                    const ok = await save('menu/' + item.id, 'patch',
                      { isAvailable: !item.is_available, expectedRevision: item.revision }, '供應狀態已更新');
                    if (ok && item.id === editing?.id) {
                      select(null);
                    }
                  }}>{item.is_available ? '下架停售' : '重新上架'}</button>
              </div>
            </article>
          ))}
        </div>
      </section>
    </>
  );
}
