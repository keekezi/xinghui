// 使用须知：第一次点生成前弹出，勾选「我已了解」才能继续，只弹一次；之后可以从「更多」或快捷键面板重看。
// 须知全文集中在这一个文件，方便老板和法务改字。下面的措辞是初稿，上线前请过目。
import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Btn } from '../components/controls';
import { generateBlock, tryGenerate } from './GenerateButton';
import { closeDialog, setPrefs, t2i } from './state';
import { Dialog, Icon } from './ui';
import type { IconName } from './ui';

/** 须知要点。改文案只动这里 */
export const COMPLIANCE_POINTS: readonly { icon: IconName; title: string; body: string }[] = [
  {
    icon: 'create',
    title: '生成内容由 AI 生成',
    body: '这里出的每一张图都是 AI 生成的，不是实拍。对外发布、投放时，请按现行 AI 生成内容标识的相关规定和发布平台的要求做好标识。导出的文件里会写入 AI 生成的标识信息，导出面板里还可以加「AI 生成」角标。',
  },
  {
    icon: 'check',
    title: '商用前自行确认不侵权',
    body: '模型可能画出与现有作品、商标、包装、角色相似的内容。用于商品主图、广告、印刷品之前，请自己核对画面里有没有他人的商标、作品或其他受保护的元素。生成结果能不能商用、权利归谁，以所用模型服务商的条款为准。',
  },
  {
    icon: 'warn',
    title: '不得生成违法内容',
    body: '不要用它生成违法违规、色情暴力、虚假误导、侵害他人权益的内容。提示词和生成结果由使用者自己负责。',
  },
  {
    icon: 'info',
    title: '涉及真人肖像须获授权',
    body: '不要生成可识别的真实人物（包括名人和普通人）的形象，除非已经拿到本人的明确授权。上传参考图时同样如此：参考图里有真人的，先确认有权使用。',
  },
];

export function ComplianceDialog(): ReactNode {
  const acked = t2i.use((s) => s.prefs.complianceAck);
  // 打开时还没确认过：这是点「生成」触发的，确认后接着生成
  const [first] = useState(!acked);
  const [checked, setChecked] = useState(false);
  // 从菜单里打开、编辑器还空着时，确认后不去生成
  const canGenerate = t2i.use((s) => generateBlock(s) === null);

  const agree = () => {
    setPrefs({ complianceAck: true });
    closeDialog();
    if (canGenerate) void tryGenerate();
  };

  return (
    <Dialog
      title="使用须知" size="md" className="t2i-comply" onClose={closeDialog}
      footer={first ? (
        <>
          <label className={`t2i-comply-check ${checked ? 'is-on' : ''}`}>
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} data-autofocus />
            <span className="t2i-comply-box"><Icon name="check" size={12} /></span>
            <span>我已了解以上四条</span>
          </label>
          <Btn onClick={closeDialog}>{canGenerate ? '先不生成' : '以后再说'}</Btn>
          <Btn variant="primary" className="t2i-comply-ok" disabled={!checked} onClick={agree}>{canGenerate ? '同意并开始生成' : '同意'}</Btn>
        </>
      ) : (
        <Btn variant="primary" data-autofocus onClick={closeDialog}>知道了</Btn>
      )}
    >
      <p className="t2i-comply-lead">{first ? '开始出图前，请先看完这四条。只在第一次生成时出现，之后可以在「更多」里重看。' : '你已经确认过这份须知。内容如下，随时可以回来看。'}</p>
      <ol className="t2i-comply-list">
        {COMPLIANCE_POINTS.map((p, i) => (
          <li key={p.title} style={{ ['--i' as string]: i } as CSSProperties}>
            <span className="t2i-comply-icon"><Icon name={p.icon} size={16} /></span>
            <div>
              <strong>{p.title}</strong>
              <p>{p.body}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="t2i-comply-foot">这份须知是使用提醒，不构成法律意见。具体的标识方式和授权要求，以现行法规和发布平台的规则为准。</p>
    </Dialog>
  );
}
