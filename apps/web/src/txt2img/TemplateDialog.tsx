// 模板详情：完整提示词（变量高亮）、反向词、变量表、推荐画幅、用它出过的图；
// 套用、套用并生成、收藏、另存为我的模板；我的模板多出编辑、复制、删除。
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Btn } from '../components/controls';
import type { PromptTemplate } from './library/types';
import { categoryOf, findTemplate } from './library/index';
import { fillVars, tokenize } from './compose';
import { presetOf } from './presets';
import { askConfirm, closeDialog, deleteUserTemplate, openDialog, t2i, toast, toggleFavTemplate } from './state';
import { useThumbUrl } from './urls';
import type { AssetMeta } from './types';
import { Dialog, Empty, Icon, Menu } from './ui';
import { RatioThumb, applyAndGo, isCustom } from './TemplateCard';
import { RATIO_NAMES } from './TemplateEditor';
import './library.css';

/** 复制文字。局域网 http 下没有 clipboard 接口，退回老办法 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* 走下面的老办法 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

function UsedThumb({ asset }: { asset: AssetMeta }): ReactNode {
  const url = useThumbUrl(asset.id);
  return (
    <button type="button" className="t2i-tpl-used-item" title={asset.title || '看大图'} onClick={() => openDialog({ type: 'viewer', assetId: asset.id, scope: 'assets' })}>
      {url ? <img src={url} alt={asset.title} loading="lazy" draggable={false} /> : <span className="t2i-tpl-used-wait" />}
    </button>
  );
}

function Detail({ tpl }: { tpl: PromptTemplate }): ReactNode {
  const fav = t2i.use((s) => s.lib.fav.includes(tpl.id));
  const assets = t2i.use((s) => s.assets);
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const custom = isCustom(tpl);
  const cat = categoryOf(tpl.id);
  const vars = tpl.vars ?? [];
  const preset = presetOf(tpl.ratio);

  const parts = useMemo(() => tokenize(tpl.prompt), [tpl.prompt]);
  const defaults = useMemo(() => new Map(vars.map((v) => [v.key, v])), [vars]);
  const used = useMemo(() => {
    const out: AssetMeta[] = [];
    for (const a of assets) {
      if (a.trashedAt === 0 && a.params.source.templateId === tpl.id) { out.push(a); if (out.length === 6) break; }
    }
    return out;
  }, [assets, tpl.id]);

  const go = async (run: boolean) => {
    if (busy) return;
    setBusy(true);
    try { await applyAndGo(tpl, run); } finally { setBusy(false); }
  };
  const copy = async () => {
    const ok = await copyText(filled ? fillVars(tpl.prompt, vars, {}) : tpl.prompt);
    toast(ok ? '提示词已复制' : '复制没成功，请手动选中文字复制');
  };
  const saveAs = (title: string) => openDialog({ type: 'templateEditor', templateId: null, seed: { ...tpl, title } });
  const onMenu = async (id: string) => {
    if (id === 'edit') openDialog({ type: 'templateEditor', templateId: tpl.id });
    else if (id === 'copy') saveAs(`${tpl.title} 副本`);
    else if (id === 'delete') {
      const ok = await askConfirm({ title: `删除「${tpl.title}」？`, body: '只删这条我的模板，用它出过的图不受影响。删了找不回来。', ok: '删除', danger: true });
      if (!ok) return;
      await deleteUserTemplate(tpl.id);
      if (t2i.get().dialog?.type === 'template') closeDialog();
      toast(`已删除「${tpl.title}」`);
    }
  };

  return (
    <Dialog
      title={tpl.title} size="md" className="t2i-tpl-dialog" onClose={closeDialog}
      footer={
        <>
          <button type="button" className={`t2i-tpl-fav ${fav ? 'is-on' : ''}`} aria-pressed={fav} onClick={() => toggleFavTemplate(tpl.id)}>
            <Icon name={fav ? 'star-fill' : 'star'} size={14} />{fav ? '已收藏' : '收藏'}
          </button>
          {custom ? (
            <Menu
              label="编辑、复制、删除" trigger={<span className="t2i-tpl-more"><Icon name="more" size={14} />管理</span>}
              items={[{ id: 'edit', label: '编辑', icon: 'edit' }, { id: 'copy', label: '复制一份', icon: 'copy' }, { id: 'delete', label: '删除', icon: 'trash', danger: true }]}
              onPick={(id) => { void onMenu(id); }}
            />
          ) : (
            <button type="button" className="t2i-tpl-more" onClick={() => saveAs(tpl.title)}><Icon name="plus" size={14} />另存为我的模板</button>
          )}
          <span className="t2i-foot-gap" />
          <Btn disabled={busy} onClick={() => { void go(false); }}>套用</Btn>
          <Btn variant="primary" className="t2i-btn-hot" data-autofocus disabled={busy} onClick={() => { void go(true); }}>套用并生成</Btn>
        </>
      }
    >
      <div className="t2i-tpl-detail">
        <div className="t2i-tpl-meta">
          <RatioThumb ratio={tpl.ratio} size={52} />
          <div className="t2i-tpl-meta-text">
            <p className="t2i-tpl-meta-use">{tpl.use || '没有写用途'}</p>
            <p className="t2i-tpl-meta-line">
              <span className="t2i-badge is-accent">{custom ? '我的模板' : cat?.name ?? '模板库'}</span>
              <span className="t2i-badge">推荐画幅 {tpl.ratio} · {preset.id === tpl.ratio ? preset.name : RATIO_NAMES[tpl.ratio]}</span>
              {tpl.tags.map((tag) => <span key={tag} className="t2i-badge">{tag}</span>)}
            </p>
          </div>
        </div>

        <section className="t2i-tpl-sec">
          <header>
            <h3>提示词</h3>
            <span className="t2i-tpl-sec-acts">
              {vars.length > 0 && (
                <button type="button" className={`t2i-link ${filled ? 'is-on' : ''}`} aria-pressed={filled} onClick={() => setFilled((v) => !v)}>
                  {filled ? '看变量名' : '填上默认值看看'}
                </button>
              )}
              <button type="button" className="t2i-link" onClick={() => { void copy(); }}><Icon name="copy" size={12} />复制</button>
            </span>
          </header>
          <p className="t2i-tpl-body">
            {parts.map((p, i) => {
              if (p.key === null) return p.text;
              const def = defaults.get(p.key);
              return (
                <span key={i} className={`t2i-var ${filled ? 'is-filled' : ''}`} title={def ? `${def.label}，默认：${def.default || '没有默认值'}` : p.key}>
                  {filled ? (def?.default || p.text) : (def?.label ?? p.key)}
                </span>
              );
            })}
          </p>
          <p className="t2i-tpl-count num">{tpl.prompt.length} 字{vars.length > 0 ? ` · ${vars.length} 个变量` : ''}</p>
        </section>

        {vars.length > 0 && (
          <section className="t2i-tpl-sec">
            <header><h3>变量</h3><span className="t2i-tpl-sec-note">套用后在创作区填；不填就用默认值</span></header>
            <div className="t2i-tpl-vars" role="table" aria-label="变量表">
              {vars.map((v) => (
                <div key={v.key} role="row" className="t2i-tpl-var-row">
                  <span role="cell" className="t2i-tpl-var-name">{v.label}</span>
                  <span role="cell" className="t2i-tpl-var-default">{v.default || '没有默认值'}</span>
                  <span role="cell" className="t2i-tpl-var-opts">
                    {(v.options ?? []).filter((o) => o !== v.default).map((o) => <span key={o}>{o}</span>)}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        {tpl.negative && (
          <section className="t2i-tpl-sec">
            <header><h3>反向词</h3><span className="t2i-tpl-sec-note">不想出现的东西，套用时一起带入</span></header>
            <p className="t2i-tpl-negative">{tpl.negative}</p>
          </section>
        )}

        {used.length > 0 && (
          <section className="t2i-tpl-sec">
            <header><h3>用它出过的图</h3><span className="t2i-tpl-sec-note">最近 {used.length} 张</span></header>
            <div className="t2i-tpl-used">{used.map((a) => <UsedThumb key={a.id} asset={a} />)}</div>
          </section>
        )}
      </div>
    </Dialog>
  );
}

export function TemplateDialog({ templateId }: { templateId: string }): ReactNode {
  const mine = t2i.use((s) => s.userTemplates);
  const tpl = findTemplate(templateId, mine);
  if (!tpl) {
    return (
      <Dialog title="模板不在了" size="sm" onClose={closeDialog}>
        <Empty icon="library" title="找不到这条模板" desc="它可能已经被删除。" action={{ label: '关闭', onClick: closeDialog }} />
      </Dialog>
    );
  }
  return <Detail key={tpl.id} tpl={tpl} />;
}
