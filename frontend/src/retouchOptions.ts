export const DEFAULT_SKIN_STRENGTH = 30;
export const GENTLE_SKIN_LIMIT = 30;
export const defaultRetouchOptions: Record<string, unknown> = {
  preserve_moles: true, skin_strength: DEFAULT_SKIN_STRENGTH,
  background_mode: 'preserve_content', reduce_dark_circles: false, remove_stray_hair: false,
};
type RetouchContext = { category: string; portrait?: boolean; gentleOnly?: boolean };
function optionRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function skinStrengthPercent(value: unknown): number {
  if (value === 'light') return DEFAULT_SKIN_STRENGTH;
  if (value === 'medium') return 60;
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : DEFAULT_SKIN_STRENGTH;
}
export function normalizeRetouchOptions(value: unknown, context: RetouchContext): Record<string, unknown> {
  const raw = optionRecord(value), portrait = context.portrait !== false;
  const gentle = Boolean(context.gentleOnly) || ['children', 'newborn'].includes(context.category);
  const flag = (key: string, fallback: boolean) => typeof raw[key] === 'boolean' ? raw[key] : fallback;
  const options: Record<string, unknown> = {
    preserve_moles: !portrait || gentle ? true : flag('preserve_moles', true),
    skin_strength: !portrait ? DEFAULT_SKIN_STRENGTH : Math.min(gentle ? GENTLE_SKIN_LIMIT : 100, skinStrengthPercent(raw.skin_strength)),
    background_mode: raw.background_mode === 'locked' ? 'locked' : 'preserve_content',
    reduce_dark_circles: portrait && !gentle ? flag('reduce_dark_circles', false) : false,
    remove_stray_hair: portrait && !gentle ? flag('remove_stray_hair', false) : false,
  };
  if (raw.region != null) {
    const region = optionRecord(raw.region);
    options.region = { x: region.x, y: region.y, width: region.width, height: region.height };
  }
  return options;
}
export function retouchOptionSignature(value: unknown, context: RetouchContext): string {
  return JSON.stringify(normalizeRetouchOptions(value, context));
}
