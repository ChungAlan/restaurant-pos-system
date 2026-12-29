import { useState, type FormEvent } from 'react';
import { useAdminData } from './useAdminData';

interface Ingredient {
  id: number; name: string; unit: string; stock: number; threshold: number; unitCost: number; revision: number;
}
interface Item { id: number; name: string; revision: number }
interface Inventory {
  ingredients: Ingredient[];
  items: Item[];
  recipes: { itemId: number; ingredientId: number; quantity: number }[];
  movements: {
    id: number; name: string; unit: string; reason: string; delta: number; username: string | null;
    order_no: string | null; created_at: string;
  }[];
}

// 庫存、配方與異動清單共用的容器樣式。
const panel = 'bg-white p-5 rounded-2xl border border-slate-200 space-y-4 min-w-0';
// 新增與儲存按鈕的共用樣式。
const primary = 'py-2 px-4 bg-indigo-600 text-white rounded-lg font-semibold disabled:opacity-50';

/** 管理食材、配方與庫存履歷，refreshId 變更時重讀資料。 */
export default function InventoryPanel({ refreshId }: { refreshId: number }) {
  // 庫存快照、讀寫狀態、錯誤訊息與寫入入口。
  const { data, saving, error, failed, save } = useAdminData<Inventory>('inventory', refreshId, ['menu_updated']);
  const [edit, setEdit] = useState<Ingredient>(); // 開始盤點時的食材快照，保留原版本作衝突檢查。
  const [dish, setDish] = useState<Item>(); // 選取的餐點及開始編輯時的版本。
  const [parts, setParts] = useState<Record<number, number>>({}); // 以食材編號索引每份餐點的用量。
  const [message, setMessage] = useState(''); // 上次成功儲存後的提示。
  const [lowOnly, setLowOnly] = useState(false); // 控制清單是否只顯示待補貨食材。
  const ingredients = data?.ingredients ?? []; // 可供盤點及設定配方的原料清單。
  // 實際數量已達或低於安全存量的食材。
  const low = ingredients.filter(/* 含剛好等於安全量的食材 */ row => row.stock <= row.threshold);
  // 用量大於零才會納入成本與配方。
  const selected = ingredients.filter(/* 排除清空或移除的用量 */ row => parts[row.id] > 0);
  // 每份食材成本先以分加總，顯示時才換回元。
  const cost = selected.reduce(/* 依用量累計單份成本 */ (sum, row) => sum + parts[row.id] * Math.round(row.unitCost * 100), 0);
  // 最先耗盡的食材決定可供應的完整份數。
  const capacity = Math.min(...selected.map(/* 每種原料只計完整份數 */ row => Math.floor(row.stock / parts[row.id])));
  const disabled = saving || !data || failed; // 讀取異常或正在寫入時鎖定操作。

  /**
   * 新增食材或提交盤點後的總量，成功後清空表單。
   * @param event 食材表單送出事件
   */
  async function saveStock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget; // 送出後需要重設的庫存表單。
    const fields = new FormData(form); // 本次盤點的原始欄位值。
    // 寫入食材的總量、成本、安全存量及原始版本。
    const values = {
      name: fields.get('name'), unit: fields.get('unit'), stock: Number(fields.get('stock')),
      threshold: Number(fields.get('threshold')), unitCost: Number(fields.get('unitCost')),
      revision: edit?.revision, reason: fields.get('reason'),
    };
    setMessage('');
    if (await save(edit ? 'patch' : 'post', edit ? 'ingredients/' + edit.id : 'ingredients', values)) {
      form.reset();
      setMessage(edit ? '已登記盤點' : '已新增食材');
      setEdit(undefined);
      setLowOnly(false);
    }
  }

  /**
   * 從目前庫存資料還原指定餐點的每份配方。
   * @param id 選取的餐點編號，空選項對應零
   */
  function choose(id: number) {
    setMessage('');
    setDish(data?.items.find(/* 依編號取得餐點 */ item => item.id === id));
    setParts(Object.fromEntries((data?.recipes ?? []).filter(/* 保留本餐點的配方 */ r => r.itemId === id).map(/* 建立食材到用量的索引 */ r => [r.ingredientId, r.quantity])));
  }

  /**
   * 儲存正用量的食材及編輯時的餐點版本。
   * @param event 配方表單送出事件
   */
  async function saveRecipe(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dish) {
      return;
    }
    // 配方只保存餐點版本、原料編號和單份用量。
    const values = {
      revision: dish.revision, parts: selected.map(/* 轉成 API 所需的用量明細 */ row => ({ ingredientId: row.id, quantity: parts[row.id] })),
    };
    setMessage('');
    if (await save('put', 'recipes/' + dish.id, values)) {
      setDish({ ...dish, revision: dish.revision + 1 });
      setMessage('已儲存配方');
    }
  }

  return (
    <main className="max-w-7xl p-4 lg:p-8 mx-auto w-full text-slate-800 space-y-5 text-sm
      [&_label]:font-medium [&_input]:border [&_input]:rounded-lg [&_input]:p-2 [&_input]:w-full [&_input]:border-slate-300 [&_h2]:text-lg [&_h2]:font-bold">
      {failed && <p role="alert">食材資料暫時無法更新，請按刷新。</p>}
      {error && <p role="alert" className="bg-rose-50 p-3 text-rose-800">{error}</p>}
      {message && <p role="status" className="text-emerald-800">{message}</p>}
      <div className="grid gap-5 lg:grid-cols-[1.2fr_1fr]">
        <section className={panel}>
          <div className="flex flex-wrap gap-3 items-center justify-between">
            <h2>食材庫存 · {ingredients.length} 種</h2>
            <button className="rounded-lg bg-amber-50 text-amber-900 p-2" aria-pressed={lowOnly}
              onClick={/* 切換補貨篩選 */ () => setLowOnly(!lowOnly)}>
              {lowOnly ? '顯示全部' : `只看缺料 · ${low.length}`}
            </button>
          </div>
          <div className="max-h-80 overflow-y-auto">
            {(lowOnly ? low : ingredients).map(/* 顯示食材和庫存警示 */ row => (
              <div key={row.id} className="flex gap-3 flex-wrap items-center py-3 border-b border-slate-100">
                <div className="flex-1 break-all"><b>{row.name}</b>
                  <p className="text-xs text-slate-500">安全量 {row.threshold} · 每 {row.unit} NT$ {row.unitCost}</p>
                </div>
                <strong>{row.stock} {row.unit}</strong>
                {row.stock <= row.threshold && <span className="text-rose-700">需補貨</span>}
                <button disabled={saving} className="p-2 rounded-lg bg-indigo-50 text-indigo-700"
                  onClick={/* 選定這項原料進入盤點 */ () => { setEdit(row); setMessage(''); }}>盤點</button>
              </div>
            ))}
            {!ingredients.length && <p>先新增食材，再選餐點設定每份用量。</p>}
            {lowOnly && !low.length && <p>全部食材均高於安全存量。</p>}
          </div>
          <form key={edit?.id ?? 0} className="space-y-3" onSubmit={saveStock}>
            <h2>{edit ? '盤點與補貨 · ' + edit.name : '登記新食材'}</h2>
            <div className="grid gap-3 grid-cols-2 sm:grid-cols-3">
              {!edit && <>
                <label>食材名稱<input name="name" required maxLength={60} placeholder="例 馬鈴薯" /></label>
                <label>計量單位<input name="unit" required maxLength={8} placeholder="g、ml、顆" /></label>
              </>}
              <label>目前庫存<input name="stock" type="number" required min="0" defaultValue={edit?.stock} /></label>
              <label>安全存量<input name="threshold" type="number" required min="0" defaultValue={edit?.threshold ?? 0} /></label>
              <label>單位成本<input name="unitCost" type="number" required min="0" step="0.01" defaultValue={edit?.unitCost} /></label>
            </div>
            {edit && <label className="block">盤點原因<input name="reason" maxLength={100} required placeholder="請填盤點後的總量，並註明補貨或耗損原因" /></label>}
            <button className={primary} disabled={disabled}>{edit ? '儲存盤點' : '新增食材'}</button>
            {edit && <button type="button" className="ml-4" onClick={/* 回到新增食材 */ () => setEdit(undefined)}>取消</button>}
          </form>
        </section>
        <form className={panel} onSubmit={saveRecipe}>
          <h2>每份配方</h2>
          <label className="block">配方餐點
            <select className="w-full border border-slate-300 rounded-lg p-2" value={dish?.id ?? ''}
              onChange={/* 依下拉選單載入配方 */ e => choose(Number(e.target.value))}>
              <option value="">請選擇餐點</option>
              {data?.items.map(/* 列出可設定配方的餐點 */ item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <p className="text-slate-500">用量填 0 或留空即可從配方移除。若有設定餐點限量，顧客看到的份數取兩者較小值。</p>
          {dish && <>
            <div className="space-y-3 max-h-80 overflow-y-auto">
              {ingredients.map(/* 逐一輸入原料用量 */ row => (
                <label key={row.id} className="grid gap-2 grid-cols-[1fr_6rem_3rem] items-center">
                  <span className="break-all">{row.name}</span>
                  <input aria-label={row.name + '每份用量'} type="number" min="0" max="1000000" placeholder="0"
                    value={parts[row.id] ?? ''}
                    onChange={/* 只更新這種食材的用量 */ e => setParts({ ...parts, [row.id]: Number(e.target.value) })} />
                  {row.unit}
                </label>
              ))}
            </div>
            <div className="rounded-xl bg-indigo-50 p-4 text-indigo-900 space-y-1">
              <b>{selected.length ? `每份食材成本 NT$ ${cost / 100}` : '未指定食材'}</b>
              <p>{selected.length ? `依食材可供應 ${capacity} 份` : '不扣食材，仍受餐點限量限制'}</p>
            </div>
            <button disabled={disabled} className={primary}>儲存配方</button>
            <button type="button" className="ml-4" onClick={/* 捨棄草稿並讀取最新配方 */ () => choose(dish.id)}>重新讀取</button>
          </>}
        </form>
      </div>
      <section className={panel}>
        <h2>庫存異動 · 最近 60 筆</h2>
        {data?.movements.map(/* 逐筆顯示數量增減與來源 */ row => (
          <div key={row.id} className="grid gap-2 md:grid-cols-[12rem_1fr_1fr_1fr_2fr] break-words border-t border-slate-100 pt-3">
            <time>{new Date(row.created_at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}</time>
            <b>{row.name}</b>
            <span className={row.delta < 0 ? 'text-amber-800' : 'text-emerald-700'}>{row.delta > 0 && '+'}{row.delta} {row.unit}</span>
            <span>{row.reason}</span><span>{[row.username, row.order_no].filter(Boolean).join(' · ')}</span>
          </div>
        ))}
      </section>
    </main>
  );
}
