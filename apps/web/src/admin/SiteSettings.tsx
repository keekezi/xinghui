// 站点设置：注册开关。关掉后新用户注册不了，已有账号照常登录。
import { useCallback, useEffect, useState } from 'react';
import { Notice, Switch } from '../settings/fields';
import { adminError, getSiteSettings, saveSiteSettings } from './api';
import type { SiteSettings as Data } from './api';
import { ConfirmDialog, ErrorBox, Loading, admToast } from './ui';

export function SiteSettings() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [ask, setAsk] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy(true); setError(null);
    try { setData(await getSiteSettings()); } catch (e) { setError(adminError(e)); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const save = async (open: boolean) => {
    setSaving(true); setSaveError(null);
    try {
      const next = await saveSiteSettings({ registrationOpen: open });
      setData(next);
      setAsk(null);
      admToast(next.registrationOpen ? '已开放注册' : '已关闭注册，新用户暂时注册不了');
    } catch (e) { setSaveError(adminError(e)); } finally { setSaving(false); }
  };

  if (busy && !data) return <Loading />;
  if (error && !data) return <ErrorBox text={error} onRetry={() => void load()} />;
  if (!data) return null;
  return (
    <div className="adm-site">
      <section className="adm-block adm-setting">
        <header className="adm-block-head"><h2>注册</h2></header>
        <Switch
          checked={data.registrationOpen} disabled={data.envLocked || saving} onChange={(v) => { setSaveError(null); setAsk(v); }}
          label={<span className="adm-switch-label">开放注册<b className={data.registrationOpen ? 'is-on' : 'is-off'} data-reg-state>{data.registrationOpen ? '已开放' : '已关闭'}</b></span>}
          note={data.envLocked ? '服务器环境变量 XH_REGISTRATION=closed 锁定了注册，网页上改不了。' : '关掉后登录窗口里的「注册」不可用；已有账号照常登录，管理员仍能开套餐、发积分。'}
        />
      </section>
      <Notice tone="info" title="没有验证码">注册不发验证码，靠频率限制挡滥用：同一 IP 每小时最多 5 个、每天 20 个。遇到集中刷号，先在这里关掉注册。</Notice>

      {ask !== null && (
        <ConfirmDialog
          title={ask ? '开放注册' : '关闭注册'} ok={ask ? '开放' : '关闭注册'} danger={!ask} busy={saving} error={saveError}
          onOk={() => void save(ask)} onClose={() => setAsk(null)}
          body={<p>{ask ? '开放后任何人都能注册，新账号送 100 积分（90 天有效）。' : '关闭后新用户注册不了，登录窗口会提示「暂不开放注册」。已有账号不受影响。'}</p>}
        />
      )}
    </div>
  );
}
