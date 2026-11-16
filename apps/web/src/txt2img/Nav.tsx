// 页面切换与状态读数。暗房版是左侧导轨（图标加两字标签），影楼版是顶部二级页签加当前项目、今日用量、容量；
// 窄屏两版都换成底部页签（NarrowTabs）。
import type { CSSProperties, ReactNode } from 'react';
import { openSettings } from '../shell';
import { ProjectPicker } from './ParamsPanel';
import { openDialog, setTab, setUi, t2i } from './state';
import type { T2iState } from './types';
import { bytesText, Icon, IconBtn, Menu } from './ui';
import type { IconName } from './ui';

type Tab = T2iState['tab'];
const TABS: readonly { id: Tab; icon: IconName; short: string; name: string; key: string }[] = [
  { id: 'create', icon: 'create', short: '创作', name: '创作', key: '1' },
  { id: 'assets', icon: 'assets', short: '资产', name: '我的资产', key: '2' },
  { id: 'usage', icon: 'usage', short: '用量', name: '用量', key: '3' },
];

function go(tab: Tab) {
  if (t2i.get().ui.libraryOpen) setUi({ libraryOpen: false });
  setTab(tab);
}
function toggleLibrary() {
  const s = t2i.get();
  if (s.tab !== 'create') { setTab('create'); setUi({ libraryOpen: true }); return; }
  setUi({ libraryOpen: !s.ui.libraryOpen });
}

/** 容量读数：资产占用 + 浏览器配额的占比条。超过 80% 变警示色 */
function Capacity(): ReactNode {
  const storage = t2i.use((s) => s.storage);
  const ratio = storage.quota > 0 ? Math.min(1, storage.usage / storage.quota) : 0;
  const warn = ratio > 0.8;
  return (
    <button
      type="button" className={`t2i-read t2i-read-cap ${warn ? 'is-warn' : ''}`} onClick={() => openDialog({ type: 'storage' })}
      title={`资产占用 ${bytesText(storage.assetBytes)}${storage.quota > 0 ? `，浏览器已用 ${Math.round(ratio * 100)}%` : ''}。点开看容量、清理与备份`}
    >
      <span>容量</span>
      <span className="t2i-meter" aria-hidden="true"><i style={{ transform: `scaleX(${Math.max(0.03, ratio)})` }} /></span>
      <b className="num">{bytesText(storage.assetBytes)}</b>
    </button>
  );
}

function Today(): ReactNode {
  const today = t2i.use((s) => s.today.ok);
  return (
    <button type="button" className="t2i-read" onClick={() => go('usage')} title="今天成功出图的张数。点开看用量">
      今日 <b className="num" key={today}>{today}</b> 张
    </button>
  );
}

export function Nav({ layout }: { layout: 'darkroom' | 'studio' }): ReactNode {
  const tab = t2i.use((s) => s.tab);
  const libOpen = t2i.use((s) => s.ui.libraryOpen);
  const ti = TABS.findIndex((t) => t.id === tab);

  if (layout === 'darkroom') {
    const libOn = tab === 'create' && libOpen;
    return (
      <nav className="t2i-rail" aria-label="文生图页面">
        <button type="button" className={`t2i-rail-item ${tab === 'create' && !libOn ? 'is-on' : ''}`} aria-current={tab === 'create' ? 'page' : undefined} onClick={() => go('create')} title="创作（1）">
          <Icon name="create" size={18} /><span>创作</span>
        </button>
        <button type="button" className={`t2i-rail-item ${libOn ? 'is-on' : ''}`} aria-expanded={libOn} data-tour="library" onClick={toggleLibrary} title="模板库（/）">
          <Icon name="library" size={18} /><span>模板</span>
        </button>
        {TABS.slice(1).map((t) => (
          <button key={t.id} type="button" className={`t2i-rail-item ${tab === t.id ? 'is-on' : ''}`} aria-current={tab === t.id ? 'page' : undefined} onClick={() => go(t.id)} title={`${t.name}（${t.key}）`}>
            <Icon name={t.icon} size={18} /><span>{t.short}</span>
          </button>
        ))}
        <span className="t2i-rail-gap" />
        <IconBtn icon="settings" label="设置：模型与密钥" onClick={() => openSettings('models')} />
        <IconBtn icon="help" label="快捷键（?）" onClick={() => openDialog({ type: 'shortcuts' })} />
      </nav>
    );
  }

  return (
    <nav className="t2i-tabs" aria-label="文生图页面">
      {/* 页签高亮块：Motion Prompt #060 Segmented */}
      <div className="t2i-tabs-seg" role="tablist" style={{ ['--i' as string]: Math.max(0, ti), ['--n' as string]: TABS.length } as CSSProperties}>
        <span className="t2i-tabs-thumb" />
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={t.id === tab} className={t.id === tab ? 'is-on' : ''} onClick={() => go(t.id)} title={`${t.name}（${t.key}）`}>
            <Icon name={t.icon} size={14} />{t.name}
          </button>
        ))}
      </div>
      {tab === 'create' && (
        <button type="button" className={`t2i-tabs-lib ${libOpen ? 'is-on' : ''}`} data-tour="library" aria-expanded={libOpen} onClick={toggleLibrary} title="模板库（/）">
          <Icon name="library" size={14} />模板库
        </button>
      )}
      <span className="t2i-tabs-gap" />
      <label className="t2i-tabs-project" title="新出的图自动归到这个项目">
        <Icon name="folder" size={14} /><span>当前项目</span><ProjectPicker />
      </label>
      <Today />
      <Capacity />
      <IconBtn icon="help" label="快捷键（?）" onClick={() => openDialog({ type: 'shortcuts' })} />
    </nav>
  );
}

/** 窄屏底部页签：创作 / 模板 / 资产，外加「更多」 */
export function NarrowTabs(): ReactNode {
  const tab = t2i.use((s) => s.tab);
  const libOpen = t2i.use((s) => s.ui.libraryOpen);
  const lib = tab === 'create' && libOpen;
  const items: readonly { id: string; icon: IconName; name: string; on: boolean; run: () => void }[] = [
    { id: 'create', icon: 'create', name: '创作', on: tab === 'create' && !lib, run: () => go('create') },
    { id: 'library', icon: 'library', name: '模板', on: lib, run: () => { setTab('create'); setUi({ libraryOpen: true, paramsOpen: false }); } },
    { id: 'assets', icon: 'assets', name: '资产', on: tab === 'assets', run: () => go('assets') },
  ];
  const pick = (id: string) => {
    if (id === 'usage') go('usage');
    else if (id === 'storage') openDialog({ type: 'storage' });
    else if (id === 'compliance') openDialog({ type: 'compliance' });
    else if (id === 'settings') openSettings('models');
  };
  return (
    <nav className="t2i-btabs" aria-label="文生图页面">
      {items.map((t) => (
        <button key={t.id} type="button" className={t.on ? 'is-on' : ''} aria-current={t.on ? 'page' : undefined} data-tour={t.id === 'library' ? 'library' : undefined} onClick={t.run}>
          <Icon name={t.icon} size={18} /><span>{t.name}</span>
        </button>
      ))}
      <Menu
        label="更多：用量、容量、须知、设置" trigger={<span className={`t2i-btabs-more ${tab === 'usage' ? 'is-on' : ''}`}><Icon name="more" size={18} /><span>更多</span></span>} onPick={pick}
        items={[
          { id: 'usage', label: '用量', icon: 'usage' },
          { id: 'storage', label: '容量与备份', icon: 'folder' },
          { id: 'compliance', label: '使用须知', icon: 'info' },
          { id: 'settings', label: '设置：模型与密钥', icon: 'settings' },
        ]}
      />
    </nav>
  );
}
