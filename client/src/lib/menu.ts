import type { MenuItem, ModifierGroup, Station } from '../types';

// 工作站代號對應的中文名稱。
export const stationLabels: Record<Station, string> = { HOT: '熱台', FRY: '炸台', DRINK: '飲料站' };
export const stations = Object.keys(stationLabels) as Station[]; // 可切換的工作站代號清單。

/**
 * 判斷餐點是否符合搜尋條件。
 * @param item 含名稱、簡介及標籤的餐點
 * @param search 顧客或員工輸入的關鍵字
 */
export function matchesMenu(item: MenuItem, search: string) {
  const query = search.trim().toLocaleLowerCase(); // 去除頭尾空白並統一大小寫的搜尋詞。
  return [item.name, item.description ?? '', ...item.tags].some(/* 只要任一欄位包含關鍵字就符合 */ value => value.toLocaleLowerCase().includes(query));
}

/** 將群組的 min 與 max 選擇數轉成必選或選填提示。 */
export function groupRule({ min, max }: Pick<ModifierGroup, 'min' | 'max'>) {
  if (max === 1) {
    return min ? '必選一項' : '選填・單選';
  }
  if (min === max) {
    return `必選 ${min} 項`;
  }
  return min ? `選 ${min} 至 ${max} 項` : `選填・最多 ${max} 項`;
}
