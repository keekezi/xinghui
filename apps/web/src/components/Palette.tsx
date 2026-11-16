// 命令面板（⌘K）：所有功能都能在这里搜到，不用找按钮。
import { useEffect, useMemo, useRef, useState } from 'react';
import { LOOKS } from '@xinghui/recipe';
import { diagnostics } from '../engine';
import { openSettings, setView, toggleTheme } from '../shell';
import { faceZoom } from '../mretouch/ModelStage';
import { review } from '../mretouch/ReviewBar';
import { enterRefine, mr, setMode } from '../mretouch/store';
import { applyToAll, backToEmpty, closePanel, toast, loadSample, openExport, openPanel, pickFile, removeCurrent, replayIntro, resetAll, setLook, stepPhoto, store, toggleAi, toggleSplit, toggleZoom, undo } from '../state';

/**
 * needsPhoto：照片就绪才出现；needsBatch：两张及以上才出现；needsFiles：已经有用户照片（不是手绘示例）才出现；needsAi：服务端可用才出现；
 * mode：只在本机修图 / 模型修图时出现（各自的快捷键不同）
 */
interface Cmd { id: string; name: string; group: string; key?: string; needsPhoto?: boolean; needsBatch?: boolean; needsFiles?: boolean; needsAi?: boolean; mode?: 'local' | 'model'; run: () => void }

const COMMANDS: Cmd[] = [
  ...LOOKS.map((l, i): Cmd => ({ id: l.id, name: `风格：${l.name}`, group: l.hint, key: String(i + 1), needsPhoto: true, mode: 'local', run: () => setLook(l.id) })),
  { id: 'export', name: '导出', group: '照片', key: 'E', needsPhoto: true, mode: 'local', run: () => openPanel('export') },
  { id: 'export-m', name: '导出', group: '照片', needsPhoto: true, mode: 'model', run: () => openPanel('export') },
  { id: 'split', name: '分屏对比', group: '查看', key: 'C', needsPhoto: true, mode: 'local', run: toggleSplit },
  { id: 'zoom', name: '放大看细节', group: '查看', key: 'Z', needsPhoto: true, mode: 'local', run: toggleZoom },
  { id: 'to-model', name: '切到模型修图', group: '修图方式 · 交给生图模型精修或改造', needsPhoto: true, mode: 'local', run: () => setMode('model') },
  { id: 'to-local', name: '切到本机修图', group: '修图方式 · 在这台电脑上修，不上传', mode: 'model', run: () => { if (!mr.get().modeForced) setMode('local'); else toast('本机修图在这台电脑上用不了'); } },
  { id: 'approve-all', name: '全部通过', group: '模型修图 · 和原片一致的成片一起通过', needsPhoto: true, mode: 'model', run: review.approveAll },
  { id: 'pause', name: '暂停队列 / 继续', group: '模型修图 · 进行中的做完，不再开始新的', mode: 'model', run: review.togglePause },
  { id: 'face', name: '脸部特写', group: '模型修图 · 放大到主脸并分屏', key: 'F', needsPhoto: true, mode: 'model', run: () => void faceZoom(!mr.get().compare.faceZoom) },
  { id: 'region', name: '局部重做', group: '模型修图 · 框一块，只修这一块', needsPhoto: true, mode: 'model', run: review.region },
  { id: 'sheet', name: '修图单', group: '查看', needsPhoto: true, run: () => openPanel('sheet') },
  { id: 'drawer', name: '更多调整', group: '调整', needsPhoto: true, mode: 'local', run: () => openPanel('drawer') },
  { id: 'undo', name: '撤销', group: '调整', key: '⌘Z', needsPhoto: true, mode: 'local', run: undo },
  { id: 'reset', name: '恢复默认', group: '调整', needsPhoto: true, mode: 'local', run: resetAll },
  { id: 'prev', name: '上一张', group: '这一批', key: '←', needsBatch: true, run: () => stepPhoto(-1) },
  { id: 'next', name: '下一张', group: '这一批', key: '→', needsBatch: true, run: () => stepPhoto(1) },
  { id: 'apply-all', name: '应用到全部', group: '这一批 · 风格、强度和滑杆', needsBatch: true, needsPhoto: true, mode: 'local', run: applyToAll },
  { id: 'export-all', name: '导出全部', group: '这一批', needsBatch: true, needsPhoto: true, run: () => openExport('all') },
  { id: 'remove', name: '移除这一张', group: '这一批', key: 'Del', needsBatch: true, run: removeCurrent },
  { id: 'append', name: '追加照片', group: '这一批', needsFiles: true, run: pickFile },
  { id: 'open', name: '选择照片', group: '照片 · 可多选', run: pickFile },
  { id: 'sample', name: '打开示例', group: '照片', run: loadSample },
  { id: 'close', name: '换一张照片', group: '照片', needsPhoto: true, run: backToEmpty },
  { id: 'refine', name: '模型精修', group: '照片 · 切到模型修图，档次精修，以本机成片为底', needsFiles: true, run: enterRefine },
  { id: 'create', name: '文生图工作台', group: '工作台 · 用提示词出商业配图', run: () => setView('create') },
  { id: 'settings', name: '设置', group: '其他 · 模型与密钥', run: () => openSettings('models') },
  { id: 'theme', name: '切换外观', group: '其他 · 暗房 / 影楼', run: toggleTheme },
  { id: 'intro', name: '重播开场', group: '其他', run: replayIntro },
  { id: 'diag', name: '复制诊断信息', group: '其他 · 显卡、浏览器和报错，不含照片', run: copyDiagnostics },
  // 名字随开关状态变化，见下面的 label()
  { id: 'ai', name: 'AI 微调', group: '会把一张缩小的预览图发给服务端，用来判断怎么调', needsAi: true, run: toggleAi },
];

export function Palette() {
  const open = store.use((s) => s.panel === 'palette');
  const ready = store.use((s) => s.phase === 'ready');
  const count = store.use((s) => s.photos.length);
  const aiAvailable = store.use((s) => s.aiAvailable);
  const aiEnabled = store.use((s) => s.aiEnabled);
  const mode = mr.use((s) => s.mode);
  const label = (c: Cmd) => (c.id === 'ai' ? `AI 微调：${aiEnabled ? '开（点一下关闭）' : '关（点一下打开）'}` : c.name);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const list = useMemo(() => {
    const k = q.trim().toLowerCase();
    return COMMANDS.filter(
      (c) => (!c.mode || c.mode === mode) && (ready || !c.needsPhoto) && (count > 1 || !c.needsBatch) && (count > 0 || !c.needsFiles) && (aiAvailable || !c.needsAi) && (!k || `${c.name}${c.group}${c.id}`.toLowerCase().includes(k)),
    );
  }, [q, ready, count, aiAvailable, mode]);

  useEffect(() => {
    if (open) {
      setQ('');
      setSel(0);
      input.current?.focus();
    }
  }, [open]);

  if (!open) return null;
  const run = (c: Cmd | undefined) => {
    if (!c) return;
    closePanel();
    c.run();
  };
  return (
    <div className="scrim" onPointerDown={closePanel}>
      <div className="palette" role="dialog" aria-label="命令面板" onPointerDown={(e) => e.stopPropagation()}>
        <input
          ref={input}
          value={q}
          placeholder="想做什么？"
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(list.length - 1, s + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
            else if (e.key === 'Enter') run(list[sel]);
          }}
        />
        <ul>
          {list.map((c, i) => (
            <li key={c.id} className={i === sel ? 'is-sel' : ''} onPointerEnter={() => setSel(i)} onClick={() => run(c)}>
              <span>{label(c)}</span>
              <em>{c.group}</em>
              {c.key && <kbd>{c.key}</kbd>}
            </li>
          ))}
          {list.length === 0 && <li className="none">没有找到这个功能</li>}
        </ul>
      </div>
    </div>
  );
}

/**
 * 「复制诊断信息」：把 window.__xh.diagnostics 的 JSON 写进剪贴板；写不进（权限、非安全来源）就弹一个可选中的文本框，
 * 让用户自己全选复制。文本框是临时的 DOM，不进 React 状态。
 */
function copyDiagnostics() {
  const text = JSON.stringify(diagnostics(), null, 2);
  const fallback = () => {
    document.querySelector('.diag-box')?.remove();
    const box = document.createElement('div');
    box.className = 'diag-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '诊断信息');
    box.style.cssText = 'position:fixed;inset:10vh 10vw;z-index:9999;display:flex;flex-direction:column;gap:8px;padding:16px;border-radius:12px;background:var(--panel,#1c1b1a);color:var(--ink,#eee);box-shadow:0 20px 60px rgba(0,0,0,.5);font:13px/1.5 system-ui,sans-serif';
    const p = document.createElement('p');
    p.textContent = '没能写进剪贴板。下面的内容已经全选，按 ⌘C 或 Ctrl+C 复制。';
    const ta = document.createElement('textarea');
    ta.readOnly = true;
    ta.value = text;
    ta.style.cssText = 'flex:1;width:100%;font:12px/1.4 ui-monospace,monospace;background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.15);border-radius:8px;padding:8px';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.className = 'btn';
    close.onclick = () => box.remove();
    box.append(p, ta, close);
    document.body.appendChild(box);
    ta.focus();
    ta.select();
  };
  try {
    if (!navigator.clipboard?.writeText) return fallback();
    navigator.clipboard.writeText(text).then(() => toast('诊断信息已复制'), fallback);
  } catch {
    fallback();
  }
}
