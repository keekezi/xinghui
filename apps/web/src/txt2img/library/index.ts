// 提示词库汇总：20 个分类、11 组修饰词。内容在同目录 cat-*.ts 与 modifiers.ts，这里只做汇总和查找。
import type { ModifierGroup, PromptCategory, PromptTemplate } from './types';
import { catEcom } from './cat-ecom';
import { catFood } from './cat-food';
import { catBeauty } from './cat-beauty';
import { catFashion } from './cat-fashion';
import { catJewelry } from './cat-jewelry';
import { catDigital } from './cat-digital';
import { catHome } from './cat-home';
import { catBaby } from './cat-baby';
import { catHealth } from './cat-health';
import { catStudio } from './cat-studio';
import { catPoster } from './cat-poster';
import { catFestival } from './cat-festival';
import { catSocial } from './cat-social';
import { catBrand } from './cat-brand';
import { catSpace } from './cat-space';
import { catPortrait } from './cat-portrait';
import { catIndustry } from './cat-industry';
import { catTravel } from './cat-travel';
import { catIllus } from './cat-illus';
import { catTexture } from './cat-texture';
import { MODIFIERS } from './modifiers';

export type { ModifierGroup, ModifierItem, PromptCategory, PromptTemplate, PromptVar, RatioId } from './types';

/** 20 个分类，按展示顺序 */
export const CATEGORIES: readonly PromptCategory[] = [
  catEcom, catFood, catBeauty, catFashion, catJewelry, catDigital, catHome, catBaby, catHealth, catStudio,
  catPoster, catFestival, catSocial, catBrand, catSpace, catPortrait, catIndustry, catTravel, catIllus, catTexture,
];

/** 11 组修饰词 */
export const MODIFIER_GROUPS: readonly ModifierGroup[] = MODIFIERS;

/** 所有库模板摊平 */
export const ALL_TEMPLATES: readonly PromptTemplate[] = CATEGORIES.flatMap((c) => c.templates);
export const TEMPLATE_COUNT: number = ALL_TEMPLATES.length;

const byId = new Map<string, PromptTemplate>();
const catByTemplate = new Map<string, PromptCategory>();
const catById = new Map<string, PromptCategory>();
for (const c of CATEGORIES) {
  catById.set(c.id, c);
  for (const t of c.templates) {
    byId.set(t.id, t);
    catByTemplate.set(t.id, c);
  }
}

/** 按 id 找库模板 */
export function templateById(id: string): PromptTemplate | undefined {
  return byId.get(id);
}

/** 模板属于哪个分类（按 id 前缀）；我的模板返回 undefined */
export function categoryOf(templateId: string): PromptCategory | undefined {
  const hit = catByTemplate.get(templateId);
  if (hit) return hit;
  const cut = templateId.lastIndexOf('-');
  return cut > 0 ? catById.get(templateId.slice(0, cut)) : undefined;
}

/** 空状态用的「试试这个」：从 6 个分类各取第一条 */
export const STARTERS: readonly PromptTemplate[] = ['ecom', 'food', 'beauty', 'poster', 'social', 'portrait']
  .map((id) => catById.get(id)?.templates[0])
  .filter((t): t is PromptTemplate => t !== undefined);

/** 库模板找不到就到我的模板里找 */
export function findTemplate(id: string, mine: readonly PromptTemplate[]): PromptTemplate | undefined {
  return byId.get(id) ?? mine.find((t) => t.id === id);
}
