// 新建与改名项目。新建时可以顺手把已选的图移进来、设成「当前项目」（之后新出的图自动归进去）。
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Btn } from '../components/controls';
import type { Id } from './types';
import { askConfirm, closeDialog, setPrefs, t2i, toast } from './state';
import { clearSelection, createProject, moveToProject, removeProject, renameProject, setFilter } from './assets';
import { Dialog, Field, Icon, Switch } from './ui';
import './assets.css';

const NAME_MAX = 24;

export function ProjectDialog({ projectId }: { projectId: Id | null }): ReactNode {
  const projects = t2i.use((s) => s.projects);
  const selection = t2i.use((s) => s.selection);
  const assets = t2i.use((s) => s.assets);
  const current = t2i.use((s) => s.prefs.currentProjectId);
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  const [name, setName] = useState(project?.name ?? '');
  const [moveIn, setMoveIn] = useState(true);
  const [asCurrent, setAsCurrent] = useState(projectId ? current === projectId : false);
  const [busy, setBusy] = useState(false);

  const clean = name.trim();
  const clash = projects.some((p) => p.name === clean && p.id !== projectId);
  const problem = !clean ? '起个名字' : clash ? '已经有同名项目' : null;
  const count = projectId ? assets.filter((a) => a.projectId === projectId && !a.trashedAt).length : 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problem || busy) return;
    setBusy(true);
    try {
      if (project) {
        if (clean !== project.name) await renameProject(project.id, clean);
        if (asCurrent !== (current === project.id)) setPrefs({ currentProjectId: asCurrent ? project.id : '' });
        toast('项目已保存');
      } else {
        const p = await createProject(clean);
        if (moveIn && selection.length) {
          await moveToProject(selection, p.id);
          clearSelection();
          toast(`已建项目「${p.name}」，移入 ${selection.length} 张`);
        } else toast(`已建项目「${p.name}」`);
        if (asCurrent) setPrefs({ currentProjectId: p.id });
      }
      closeDialog();
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : '没能保存项目');
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!project) return;
    const ok = await askConfirm({
      title: `删除项目「${project.name}」？`,
      body: count ? `项目里的 ${count} 张图不会删，会回到「未归档」。` : '这个项目是空的。',
      ok: '删除项目', danger: true,
    });
    if (!ok) return;
    try {
      await removeProject(project.id);
      if (t2i.get().filter.scope === project.id) setFilter({ scope: 'all' });
      if (t2i.get().prefs.currentProjectId === project.id) setPrefs({ currentProjectId: '' });
      toast('项目已删除，图在「未归档」里');
      closeDialog();
    } catch { toast('没能删除项目'); }
  };

  return (
    <Dialog
      title={project ? '项目设置' : '新建项目'} size="sm" className="t2i-project-dialog" onClose={closeDialog}
      footer={
        <>
          {project && <Btn variant="quiet" className="t2i-btn-danger t2i-project-del" onClick={() => void remove()}><Icon name="trash" size={14} />删除项目</Btn>}
          <Btn onClick={closeDialog}>取消</Btn>
          <Btn variant="primary" type="submit" form="t2i-project-form" disabled={!!problem || busy}>{project ? '保存' : '新建'}</Btn>
        </>
      }
    >
      <form id="t2i-project-form" className="t2i-project-form" onSubmit={(e) => void submit(e)}>
        <Field label="项目名" hint={clean && problem ? <span className="t2i-form-bad">{problem}</span> : '按客户、活动或店铺来分，比如「春季上新」。'}>
          <input className="t2i-input" value={name} maxLength={NAME_MAX} placeholder="春季上新" aria-label="项目名" data-autofocus onChange={(e) => setName(e.target.value)} />
        </Field>
        {!project && selection.length > 0 && <Switch checked={moveIn} onChange={setMoveIn} label={`把已选的 ${selection.length} 张移进来`} />}
        <Switch checked={asCurrent} onChange={setAsCurrent} label="设为当前项目（新出的图自动归到这里）" />
        {project && <p className="t2i-form-note">项目里现有 {count} 张图。删除项目不删图。</p>}
      </form>
    </Dialog>
  );
}
