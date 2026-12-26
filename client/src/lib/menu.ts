import type { MenuItem, ModifierGroup, Station } from '../types';

export const stationLabels: Record<Station, string> = { HOT: '熱台', FRY: '炸台', DRINK: '飲料站' };
export const stations = Object.keys(stationLabels) as Station[];

export function matchesMenu(item: MenuItem, search: string) {
  const query = search.trim().toLocaleLowerCase();
  return [item.name, item.description ?? '', ...item.tags].some(value => value.toLocaleLowerCase().includes(query));
}

export function groupRule({ min, max }: Pick<ModifierGroup, 'min' | 'max'>) {
  if (max === 1) {
    return min ? '必選一項' : '選填・單選';
  }
  if (min === max) {
    return `必選 ${min} 項`;
  }
  return min ? `選 ${min} 至 ${max} 項` : `選填・最多 ${max} 項`;
}
