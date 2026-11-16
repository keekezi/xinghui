// run-guard.cjs 打包用的入口：只收 B 包里不依赖浏览器的像素运算（配准、比对、保脸、局部闸门、像素工具）。
export * as pixels from '../../../apps/web/src/mretouch/pixels';
export * as align from '../../../apps/web/src/mretouch/align';
export { checkIdentity, findFace, GUARD_RULES, GUARD_REASON, metricsLine, shiftText } from '../../../apps/web/src/mretouch/guard';
export { keepFace, KEEP_RULES } from '../../../apps/web/src/mretouch/faceKeep';
export * as region from '../../../apps/web/src/mretouch/region';
export { targetSize } from '../../../apps/web/src/api';
