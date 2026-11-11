import { useEffect, useState } from 'react';
import { Baby, BriefcaseBusiness, Building2, Camera, CarFront, FileImage, Flower2, Gem, GraduationCap, Heart, House, Image, Landmark, MapPin, Mic2, Mountain, Package, PawPrint, ScanFace, Shirt, Sparkles, Trophy, Users, Utensils, WandSparkles, type LucideIcon } from 'lucide-react';
import type { Category } from './types';
import { categoryNames } from './ui';

const icons: Record<string, LucideIcon> = { maternity:Heart,children:Baby,newborn:Baby,family:Users,wedding:Heart,portrait:ScanFace,couple:Heart,graduation:GraduationCap,business:BriefcaseBusiness,idphoto:ScanFace,travel:MapPin,senior:Users,product:Package,food:Utensils,jewelry:Gem,fashion:Shirt,beauty:Sparkles,automobile:CarFront,interior:House,architecture:Landmark,landscape:Mountain,city:Building2,pet:PawPrint,plants:Flower2,event:Users,sports:Trophy,concert:Mic2,wedding_report:Camera,restoration:WandSparkles,document:FileImage };
const groupMap: Record<string, string> = {maternity:'portrait',children:'portrait',newborn:'portrait',family:'portrait',wedding:'portrait',portrait:'portrait',couple:'milestones',graduation:'milestones',business:'milestones',idphoto:'milestones',travel:'milestones',senior:'milestones',product:'commercial',food:'commercial',jewelry:'commercial',fashion:'commercial',beauty:'commercial',automobile:'commercial',interior:'scenes',architecture:'scenes',landscape:'scenes',city:'scenes',pet:'scenes',plants:'scenes',event:'documentary',sports:'documentary',concert:'documentary',wedding_report:'documentary',restoration:'documentary',document:'documentary'};

type CategoryPhoto = { src: string; srcSet?: string; width: number; height: number; position?: string };
const generatedCategories = [
  'maternity','children','family','wedding',
  'newborn','portrait','couple','graduation','business','idphoto','travel','senior',
  'product','food','jewelry','fashion','beauty','automobile','interior','architecture',
  'landscape','city','pet','plants','event','sports','concert','wedding_report','restoration','document',
] as const;
const generatedPhotos: Record<string, CategoryPhoto> = Object.fromEntries(generatedCategories.map(key => [key, {
  src: '/category-images/' + key + '.webp',
  srcSet: '/category-images/' + key + '-480.webp 480w, /category-images/' + key + '.webp 960w',
  width: 960, height: 640, position: key === 'maternity' ? 'center 30%' : 'center center',
}]));
// One illustrated photography scene per category, reused across that category's style cards.
// These are not customer originals or before/after retouching evidence.
export const categoryPhotos: Readonly<Record<string, CategoryPhoto>> = {
  ...generatedPhotos,
};

function ownValue<T>(values: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
}

export function CategoryIcon({ category, size = 24 }: { category: string; size?: number }) {
  const Icon = ownValue(icons, category) || Image;
  return <Icon size={size} strokeWidth={1.5} />;
}
export function CategoryCover({ category, compact = false, label, photo = true, priority = false, sizes }: {
  category: Category | string; compact?: boolean; label?: string; photo?: boolean; priority?: boolean; sizes?: string;
}) {
  const key = typeof category === 'string' ? category : category.key;
  const group = (typeof category === 'string' ? ownValue(groupMap, key) : category.group) || ownValue(groupMap, key) || 'other';
  const name = typeof category === 'string' ? ownValue(categoryNames, key) || key : category.name;
  const picture = photo ? ownValue(categoryPhotos, key) : undefined;
  const [failedSource,setFailedSource] = useState('');
  useEffect(() => setFailedSource(''),[picture?.src]);
  const failed = Boolean(picture && failedSource === picture.src);
  if (picture && !failed) return <div className={'category-cover is-photo' + (compact ? ' compact' : '')} data-category={key} data-photo-state="image">
    <img key={picture.src} src={picture.src} srcSet={picture.srcSet} sizes={picture.srcSet ? sizes || '(max-width: 640px) calc(100vw - 48px), (max-width: 1100px) 45vw, 420px' : undefined}
      width={picture.width} height={picture.height} style={{objectPosition:picture.position || 'center'}}
      alt={name + ' · AI合成场景图'} loading={priority ? 'eager' : 'lazy'} fetchPriority={priority ? 'high' : 'auto'} decoding="async"
      onError={() => setFailedSource(picture.src)} />
    <span className="cover-label">{label || name}</span><small className="cover-disclaimer">AI合成场景图</small>
  </div>;
  return <div className={'category-cover cover-' + group + (compact ? ' compact' : '')} aria-label={name + (failed ? '图片暂不可用' : '场景标识')} data-category={key} data-photo-state={failed ? 'error' : 'placeholder'}>
    <span className="cover-orbit" /><span className="cover-orbit second" /><span className="cover-grid" />
    <div className="cover-pictogram"><CategoryIcon category={key} size={compact ? 38 : 52} /></div>
    <span className="cover-label">{label || name}</span><small className="cover-disclaimer">{failed ? '图片暂不可用 · 场景示意' : '场景示意'}</small>
  </div>;
}
