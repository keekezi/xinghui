// 模板目录的入口：查找、分组、搜索。数据在 categories.ts、transforms.ts，固定文本在 common.ts。
import type { CategoryDef, CategoryGroup, StyleDef, TransformDef } from '../types';
import { CATEGORIES } from './categories';
import { REGION_PRESETS, TRANSFORM_GROUPS, TRANSFORMS } from './transforms';

export { CATEGORIES, TRANSFORMS, REGION_PRESETS, TRANSFORM_GROUPS };

/** 五组，默认展开前两组，其余折叠在「更多品类」下 */
export const GROUPS: readonly { id: CategoryGroup; name: string; defaultOpen: boolean }[] = [
  { id: 'portrait', name: '人像影楼', defaultOpen: true },
  { id: 'milestones', name: '成长与纪念', defaultOpen: true },
  { id: 'commercial', name: '商业产品', defaultOpen: false },
  { id: 'scenes', name: '空间与自然', defaultOpen: false },
  { id: 'documentary', name: '纪实与修复', defaultOpen: false },
];

const byKey = new Map(CATEGORIES.map((c) => [c.key, c]));
const byId = new Map(TRANSFORMS.map((t) => [t.id, t]));

export function categoryOf(key: string): CategoryDef | undefined {
  return byKey.get(key);
}

export function transformOf(id: string): TransformDef | undefined {
  return byId.get(id);
}

/** 品类里的风格；找不到时返回第一个 */
export function styleOf(cat: CategoryDef, key: string | null | undefined): StyleDef {
  return cat.styles.find((s) => s.key === key) ?? cat.styles[0];
}

export function categoriesIn(group: CategoryGroup): CategoryDef[] {
  return CATEGORIES.filter((c) => c.group === group);
}

export function groupName(group: CategoryGroup): string {
  return GROUPS.find((g) => g.id === group)?.name ?? '';
}

/** 品类的类型：人像 / 轻修 / 非人像 */
export function categoryKind(cat: CategoryDef): 'portrait' | 'gentle' | 'object' {
  return cat.gentle ? 'gentle' : cat.portrait && cat.key !== 'restoration' ? 'portrait' : 'object';
}

/**
 * 按名称搜索（方案 3.3 末尾：有搜索框，按名称）。名称命中的排在前面，其次是用途说明和风格名命中的。
 * 空串返回全部，顺序同 CATEGORIES。
 */
export function searchCategories(query: string): CategoryDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return CATEGORIES.slice();
  const name: CategoryDef[] = [];
  const other: CategoryDef[] = [];
  for (const c of CATEGORIES) {
    if (c.name.toLowerCase().includes(q) || c.key.includes(q)) name.push(c);
    else if (c.hint.includes(q) || c.styles.some((s) => s.name.includes(q))) other.push(c);
  }
  return [...name, ...other];
}
