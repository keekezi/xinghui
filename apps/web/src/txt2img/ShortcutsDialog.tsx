// 快捷键面板：按 ? 打开。这里列的每个键都要真的可用；按键处理在 useT2iShortcuts.ts（通用）与大图、资产页各自的组件里。
import type { CSSProperties, ReactNode } from 'react';
import { Btn } from '../components/controls';
import { closeDialog, openDialog } from './state';
import { Dialog } from './ui';

const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = mac ? '⌘' : 'Ctrl';

export const SHORTCUT_GROUPS: readonly { name: string; items: readonly { keys: readonly string[]; desc: string }[] }[] = [
  {
    name: '创作',
    items: [
      { keys: [MOD, 'Enter'], desc: '生成' },
      { keys: ['/'], desc: '搜模板（会同时打开模板库）' },
      { keys: ['P'], desc: '回到提示词输入框' },
      { keys: [MOD, 'V'], desc: '粘贴图片当参考图' },
    ],
  },
  {
    name: '页面',
    items: [
      { keys: ['1'], desc: '创作' },
      { keys: ['2'], desc: '我的资产' },
      { keys: ['3'], desc: '用量' },
      { keys: ['Esc'], desc: '关浮层 → 关抽屉 → 取消多选' },
      { keys: ['?'], desc: '打开这个面板' },
    ],
  },
  {
    name: '大图',
    items: [
      { keys: ['←', '→'], desc: '上一张、下一张' },
      { keys: ['空格'], desc: '适应窗口与 100% 切换' },
      { keys: ['F'], desc: '收藏' },
      { keys: ['X'], desc: '进回收站并跳下一张' },
      { keys: ['D'], desc: '下载' },
      { keys: ['R'], desc: '再来一张' },
    ],
  },
  {
    name: '我的资产',
    items: [
      { keys: [MOD, 'A'], desc: '全选当前筛选结果' },
      { keys: ['Delete'], desc: '选中的进回收站' },
    ],
  },
];

export function ShortcutsDialog(): ReactNode {
  return (
    <Dialog
      title="快捷键" size="md" className="t2i-keys" onClose={closeDialog}
      footer={<><Btn onClick={() => openDialog({ type: 'compliance' })}>看使用须知</Btn><Btn variant="primary" data-autofocus onClick={closeDialog}>知道了</Btn></>}
    >
      <p className="t2i-keys-lead">正在输入框里打字时，单个字母和数字键不会触发动作，只有带 {MOD} 的组合键和 Esc 生效。</p>
      <div className="t2i-keys-grid">
        {SHORTCUT_GROUPS.map((g, gi) => (
          <section key={g.name} style={{ ['--i' as string]: gi } as CSSProperties}>
            <h4>{g.name}</h4>
            <dl>
              {g.items.map((it) => (
                <div key={it.desc}>
                  <dt>{it.keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</dt>
                  <dd>{it.desc}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
