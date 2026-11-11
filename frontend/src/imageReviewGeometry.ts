// 图片查看几何：原图像素尺寸、视口尺寸、归一化中心共享同一坐标系。
// Bounds follow the centered-image/pan-boundary mechanism reviewed in PhotoSwipe (MIT).
export interface ImageSize { width: number; height: number }
export interface ImagePoint { x: number; y: number }
export interface ResolvedImageView { scale: number; center: ImagePoint; left: number; top: number; width: number; height: number }
export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function fitImageScale(image: ImageSize, viewport: ImageSize): number {
  if (!image.width || !image.height || !viewport.width || !viewport.height) return 1;
  return Math.min(1, Math.max(1, viewport.width - 24) / image.width, Math.max(1, viewport.height - 24) / image.height);
}

export function resolveImageView(image: ImageSize, viewport: ImageSize, scale: number, center: ImagePoint): ResolvedImageView {
  const width = image.width * scale, height = image.height * scale;
  const x = width > viewport.width ? clamp(center.x, viewport.width / (2 * width), 1 - viewport.width / (2 * width)) : .5;
  const y = height > viewport.height ? clamp(center.y, viewport.height / (2 * height), 1 - viewport.height / (2 * height)) : .5;
  return { scale, center: { x, y }, left: viewport.width / 2 - x * width, top: viewport.height / 2 - y * height, width, height };
}

export function zoomImageAt(image: ImageSize, viewport: ImageSize, current: ResolvedImageView, scale: number, anchor: ImagePoint, nextAnchor = anchor): ResolvedImageView {
  const nextScale = clamp(scale, fitImageScale(image, viewport), 4);
  const imageX = (anchor.x - current.left) / current.width;
  const imageY = (anchor.y - current.top) / current.height;
  return resolveImageView(image, viewport, nextScale, {
    x: imageX - (nextAnchor.x - viewport.width / 2) / (image.width * nextScale),
    y: imageY - (nextAnchor.y - viewport.height / 2) / (image.height * nextScale),
  });
}

export function panImageBy(image: ImageSize, viewport: ImageSize, current: ResolvedImageView, delta: ImagePoint): ResolvedImageView {
  return resolveImageView(image, viewport, current.scale, { x: current.center.x - delta.x / current.width, y: current.center.y - delta.y / current.height });
}
