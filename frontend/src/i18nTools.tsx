import { useState } from 'react';
import { BookOpen, Languages } from 'lucide-react';
import { Modal, Button } from './ui';
import { go } from './api';
import { useStudio } from './store';
import { useLanguage, setLanguage } from './i18n';
import './i18n-tools.css';

const guide = [
  ['建立项目并上传原片', 'プロジェクトを作成して元画像を追加', '用一张已获授权的照片起步。也可下载下方合成样片练习。按客户建立项目，选择 JPEG、PNG 或 WebP 上传。', '利用許諾を得た写真を1枚用意します。下のサンプルも使えます。案件ごとにプロジェクトを作り、JPEG、PNG、WebP のいずれかを追加してください。'],
  ['断网后恢复上传', '転送を再開する', '队列显示服务器已确认的进度。暂停或断网后点“继续上传”。关页后回到同一账号和项目，重新选择原文件，系统只补传缺少的分片。', '一覧にはサーバーで受領済みの進捗が表示されます。「再開」で続行してください。画面を閉じた場合は同じアカウントの同じ案件で元のファイルを選び直すと、不足分だけ送信します。'],
  ['批量修图与样片', '一括編集と見本', '勾选照片，设好配方后确认整批张数和积分。想先试一张，可选择只制作样片。审片通过后会打开下一张待审成片，审完返回项目工作台。', '写真を選び、レシピを設定して枚数とポイントを確認します。先に仕上がりを見るには見本を1枚作成します。承認後は次の写真が開き、最後の1枚を承認すると案件の作業画面に戻ります。'],
  ['门店风格', '店舗スタイル', '在门店风格中上传有授权的修前修后样片，提取色调。先在另外一张样片上预览，再保存或下发。','使用許諾がある編集前後の写真から色調を抽出します。別の写真で確認し、保存または関連店舗へ配布します。'],
  ['排期和运营待办','納期と作業リスト','在门店运营中按交期查看项目，打开待审或待返工的照片。在项目设置中指定负责人。','店舗運営で納期を確認し、要確認・再編集の写真を開きます。案件設定で担当者を指定できます。'],
  ['用文字调整参数','文章で編集を指定','在局部精修内打开文字助手，输入中文或日语。逐项采用建议、选定范围并预览后保存。','部分レタッチの指示アシスタントに日本語または中国語で入力します。提案を選び、範囲とプレビューを確認してから保存します。'],
  ['照片期限与隐私','保存期間とプライバシー','新上传的原片和候选默认保存7天，店长可在团队管理中改为1至7天。旧照片适用原有规则。文字助手仅发送输入的文字；云端生图需要向图像供应商发送处理所需照片。','新規写真と候補画像の保存期間は初期設定で7日です。管理者は1～7日で設定できます。既存の写真には従来の期限が適用されます。指示アシスタントは文章のみ、クラウド画像処理は必要な画像を外部事業者に送信します。'],
  ['局部精修、审片和交付', '部分レタッチと納品', '在照片上点“局部精修”，框选皮肤后调整强度并对比预览。保存候选不覆盖原片。到“审片与交付”确认结果，再导出批准的照片。', '写真の「部分レタッチ」を開き、肌を囲んで強度とプレビューを確認します。保存しても元画像は上書きされません。「確認・納品」で結果を確認し、承認済みの写真を書き出します。']
];
export function LanguageTools() {
  const lang = useLanguage(); const ja = lang === 'ja';
  const [open,setOpen] = useState(false);
  const { data, canEdit } = useStudio();
  const credits = new Intl.NumberFormat(lang).format(Number(data.wallet?.available ?? 0));
  const choose = (path: string) => { setOpen(false); go(path); };
  return <><button type="button" className="i18n-open" aria-label={ja ? '言語と使い方' : '语言与上手指南'} onClick={() => setOpen(true)}>
    <Languages size={17}/><span>{ja ? '日本語' : '中文'}</span></button>
    {open && <Modal title={ja ? '言語と使い方' : '语言与上手指南'} onClose={() => setOpen(false)}>
      <div className="i18n-selector" aria-label="Language">
        <button lang="zh-CN" aria-pressed={!ja} onClick={() => setLanguage('zh-CN')}>简体中文</button>
        <button lang="ja" aria-pressed={ja} onClick={() => setLanguage('ja')}>日本語</button>
      </div>
      <h3>{ja ? '最初の1枚を仕上げる' : '试做第一张照片'}</h3>
      <ol className="i18n-guide">{guide.map(([zh, jp, zDesc, jDesc]) => <li key={zh}><strong>{ja ? jp : zh}</strong><p>{ja ? jDesc : zDesc}</p></li>)}</ol>
      <a className="text-link" href="/examples/wedding.jpg" download="xinghui-sample-wedding.jpg"><BookOpen size={15}/>{ja ? '練習用の合成写真を保存（JPEG）' : '下载合成练习样片（JPEG）'}</a>
      <p><a className="text-link" href="/downloads/xinghui-desktop.zip" download>{ja ? 'Windows店舗アシスタントをダウンロード（Python 3.11以上）' : '下载 Windows 门店助手（Python 3.11+）'}</a></p>
      <p className="i18n-trial">{ja ? '分割アップロードの再開、選択した写真リストの取り込み、プリント用納品パッケージの作成に対応します。' : '支持断点上传、导入选片清单及生成打印交付包。'}</p>
      <p className="i18n-trial">{data.user
        ? ja ? '利用可能ポイント：' + credits + '。有料処理は送信前に見積もりを確認してください。'
          : '当前可用 ' + credits + ' 积分。收费任务提交前请先确认报价。'
        : ja ? '登録後、スタジオで実際に使えるポイントをご確認ください。' : '注册后可在工作台查看本影楼的实际可用积分。'}</p>
      {data.user && <Button variant="secondary" onClick={()=>choose('/app/support')}>{ja?'サポートに問い合わせる':'提交帮助工单'}</Button>}
      <Button disabled={Boolean(data.user) && !canEdit} onClick={() => choose(data.user ? '/app/projects' : '/auth?mode=register')}>
        {data.user ? (ja ? '案件を開く' : '进入客片项目') : (ja ? 'スタジオを登録' : '注册影楼开始试用')}
      </Button>
    </Modal>}</>;
}
