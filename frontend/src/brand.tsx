import type { Category } from './types';
export const BRAND = '星绘-image';
export const PUBLIC_MODEL = '星际思维-星绘-flash';
export const MODEL_STATEMENT = '使用星际思维-星绘-flash模型生成';
export function BrandMark({ small = false }: { small?: boolean }) {
  return <img className={'brand-mark' + (small ? ' small' : '')} src="/brand/xinghui-image-painted-256.webp" srcSet="/brand/xinghui-image-painted-256.webp 1x, /brand/xinghui-image-painted-512.webp 2x" width={small ? 24 : 40} height={small ? 24 : 40} alt="" aria-hidden="true" decoding="async" />;
}
export function categoryGroups(categories: Category[]) { return Array.from(new Map(categories.map(c => [c.group || 'other', { key: c.group || 'other', name: c.group_name || '其他场景' }])).values()); }
export const day = (value?: string | null) => value ? value.slice(0, 10).replaceAll('-', '.') : '未设置';
export const storageSize = (bytes: number) => bytes >= 1073741824 ? (bytes / 1073741824).toFixed(1) + ' GB' : (bytes / 1048576).toFixed(1) + ' MB';

