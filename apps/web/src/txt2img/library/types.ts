// 文生图提示词库的数据类型。库内容在同目录 cat-*.ts（每个分类一个文件）与 modifiers.ts，由 index.ts 汇总。

/** 画幅：宽:高 */
export type RatioId = '1:1' | '3:4' | '4:3' | '2:3' | '3:2' | '9:16' | '16:9' | '21:9';

/** 模板里的可替换变量。提示词正文里写成 {key}，界面上给一个输入框（有 options 时再给几个快捷选项）。 */
export interface PromptVar {
  /** 只用小写英文字母，如 product */
  key: string;
  /** 输入框上的中文名，如「产品」 */
  label: string;
  /** 默认值：不填也能直接出一张像样的图 */
  default: string;
  /** 快捷选项（3–6 个），可省略 */
  options?: string[];
}

export interface PromptTemplate {
  /** 全库唯一，格式「分类 id-序号」，如 ecom-01 */
  id: string;
  /** 中文短标题，12 字以内 */
  title: string;
  /** 用途，一句话：用在哪、出来是什么 */
  use: string;
  /** 提示词正文（中文）。变量写成 {key}，每个 {key} 都要在 vars 里有定义 */
  prompt: string;
  /** 不想出现的东西（中文，逗号分隔），可省略 */
  negative?: string;
  /** 推荐画幅 */
  ratio: RatioId;
  /** 检索用的标签，2–5 个 */
  tags: string[];
  vars?: PromptVar[];
}

export interface PromptCategory {
  /** 小写英文，如 ecom */
  id: string;
  /** 中文名，如「电商主图」 */
  name: string;
  /** 一句话说明这个分类给谁用 */
  desc: string;
  templates: PromptTemplate[];
}

/** 修饰词：点一下就把 text 追加到提示词末尾 */
export interface ModifierItem { label: string; text: string }
export interface ModifierGroup {
  /** 小写英文，如 light */
  id: string;
  /** 中文名，如「光线」 */
  name: string;
  items: ModifierItem[];
}
