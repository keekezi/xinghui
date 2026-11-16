// 「我的资产」按账号分库（方案 6.4）：资产库名加用户 id 后缀，没登录或账号系统关着用旧库名。
// 这个模块在 App.tsx 里尽早 import：先登记「换人时换库」，再启动账号模块，并让资产库开库前等账号问清楚。
import { holdDbOwner, openDb, setDbOwner } from '../txt2img/db';
import { reloadFromDb, t2i } from '../txt2img/state';
import { bootAccount, onUserChange } from './store';

let switching: Promise<void> = Promise.resolve();

onUserChange((id) => {
  if (!setDbOwner(id)) return;
  // 工作台还没开过库：等它自己开（会按新库名开）
  if (!t2i.get().ready) return;
  switching = switching.then(async () => {
    try {
      const mode = await openDb();
      t2i.set({ persistence: mode, selection: [] });
      await reloadFromDb();
    } catch (e) {
      console.warn('[星绘] 换账号后重新读取资产库失败', e);
    }
  });
});

holdDbOwner(bootAccount());

/** 测试用：等换库做完 */
export const ownerSettled = (): Promise<void> => switching;
