// 账号相关的顶栏入口与浮层宿主。账号系统关着时什么都不渲染。
//   TopAccount：没登录是「登录 / 注册」按钮；登录后是积分胶囊 + 头像菜单。
//   AccountLayer：登录注册弹窗、强制改密码、积分不够卡片、积分明细抽屉、提示条。
import type { ReactNode } from 'react';
import { Btn } from '../components/controls';
import { Dialog } from '../txt2img/ui';
import { AuthDialog, PasswordDialog } from './AuthDialog';
import { CreditsChip, CreditsDrawer, goAccount } from './CreditsChip';
import { UserMenu } from './UserMenu';
import { account, accUi, closeShortage, openAuth } from './store';
import { credits } from './format';
import './owner';
import './account.css';

export function TopAccount(): ReactNode {
  const enabled = account.use((s) => s.enabled);
  const ready = account.use((s) => s.ready);
  const signed = account.use((s) => !!s.me);
  if (!enabled) return null;
  if (!signed) {
    return (
      <div className="acc-top">
        <Btn className="acc-login-btn" disabled={!ready} onClick={() => openAuth('login')}>
          <span className="acc-login-full">登录 / 注册</span>
          <span className="acc-login-short">登录</span>
        </Btn>
      </div>
    );
  }
  return (
    <div className="acc-top">
      <CreditsChip />
      <UserMenu />
    </div>
  );
}

function ShortageCard(): ReactNode {
  const s = accUi.use((x) => x.short);
  const plan = account.use((x) => x.me?.plan.id);
  if (!s) return null;
  const gap = Math.max(0, s.need - s.balance);
  return (
    <Dialog
      title="积分不够" size="sm" className="acc-dialog acc-short" onClose={closeShortage}
      footer={
        <>
          <Btn onClick={closeShortage}>先不了</Btn>
          {plan !== 'studio' && <Btn className="acc-short-plan" onClick={() => goAccount('plans')}>升级套餐</Btn>}
          <Btn variant="primary" className="acc-short-pack" data-autofocus onClick={() => goAccount('plans')}>买加油包</Btn>
        </>
      }
    >
      <div className="acc-short-figure">
        <div><span>这次要</span><b className="num">{credits(s.need)}</b></div>
        <div><span>现有</span><b className="num">{credits(s.balance)}</b></div>
        <div className="is-gap"><span>还差</span><b className="num">{credits(gap)}</b></div>
      </div>
      <p className="acc-short-text">
        补充积分后回来点「继续」就能接着做，排队中的任务都还在。
        加油包积分 12 个月有效；{plan === 'free' ? '开通套餐每月自动发积分，同时出图更多。' : '升级套餐立即生效，本周期积分按新档位重置。'}
      </p>
    </Dialog>
  );
}

function AccToast(): ReactNode {
  const t = accUi.use((s) => s.toast);
  if (!t) return null;
  return <div key={t.id} className="acc-toast" role="status">{t.text}</div>;
}

export function AccountLayer(): ReactNode {
  const enabled = account.use((s) => s.enabled);
  if (!enabled) return null;
  return (
    <div className="acc-host">
      <CreditsDrawer />
      <AuthDialog />
      <PasswordDialog />
      <ShortageCard />
      <AccToast />
    </div>
  );
}
