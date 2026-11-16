// run-runner.cjs 的测试页入口：修图台的状态（加照片）+ 模型修图的 store、队列、版本仓库 + 用量与资产库。
// 不挂任何界面组件；页面在禁用 GPU 的 Chromium 里打开，走的就是「没有显卡」的全流程。
import * as runner from '../../../apps/web/src/mretouch/runner';
import * as mstore from '../../../apps/web/src/mretouch/store';
import * as versions from '../../../apps/web/src/mretouch/versions';
import * as base from '../../../apps/web/src/mretouch/base';
import { GUARD_REASON } from '../../../apps/web/src/mretouch/guard';
import { compile } from '../../../apps/web/src/mretouch/compile';
import { addFiles, store as studio } from '../../../apps/web/src/state';
import { ApiError } from '../../../apps/web/src/api';
import { allAssets, ledgerBetween } from '../../../apps/web/src/txt2img/db';

declare global { interface Window { __t: unknown } }

window.__t = {
  runner, mstore, versions, base, compile, GUARD_REASON, ApiError, studio,
  addFiles,
  ledger: () => ledgerBetween(0, Number.MAX_SAFE_INTEGER),
  assets: () => allAssets(),
  /** base64 → File */
  file(b64: string, name: string, type = 'image/png'): File {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new File([u], name, { type });
  },
};
