# 设计系统 · 影楼云端修图

> 需求：影楼云端修图 SaaS 摄影画廊 暖白炭黑陶土色 会员工作台
> 本文件由 design-db 生成器产出；页面级覆盖见 pages/ 目录，覆盖优先级高于本文件。

## 1. 行业规则

- **行业类别**：SaaS (General)
- **推荐页面模式**：Hero + Features + CTA
- **风格优先级**：Glassmorphism + Flat Design
- **配色情绪**：Trust blue + Accent contrast
- **字体情绪**：Professional + Hierarchy
- **关键动效**：Subtle hover (200-250ms) + Smooth transitions

- **条件决策规则**：`{"if_ux_focused":["style:minimalism-and-swiss-style"],"if_data_heavy":["style:glassmorphism"]}`

## 2. 设计旋钮

- **动效强度**：4/10（标准入场）
- **信息密度**：5/10（标准节奏）
  - 间距令牌：xs:4px、sm:8px、md:16px、lg:24px、xl:32px、2xl:48px、3xl:64px
- **布局大胆度**：6/10（均衡现代）

## 3. 视觉风格

**Glassmorphism**

- 关键词：Frosted glass, transparent, blurred background, layered, vibrant background, light source, depth, multi-layer
- 主色：Translucent white: rgba(255,255,255,0.1-0.3)
- 动效方向：Backdrop blur (10-20px), subtle border (1px solid rgba white 0.2), light reflection, Z-depth
- 适用：Modern SaaS, financial dashboards, high-end corporate, lifestyle apps, modal overlays, navigation
- 不适用：Low-contrast backgrounds, critical accessibility, performance-limited, dark text on dark
- 无障碍：risk:conditional|requires:contrast-text-4.5,keyboard,visible-focus,reduced-motion
- 性能：cost:low|drivers:none
- 实现提示：backdrop-filter: blur(15px), background: rgba(255, 255, 255, 0.15), border: 1px solid rgba(255,255,255,0.2), -webkit-backdrop-filter: blur(15px), z-index layering for depth

### 实现检查清单

- [ ] Backdrop-filter blur 10-20px
- [ ] Translucent white 15-30% opacity
- [ ] Subtle border 1px light
- [ ] Vibrant background verified
- [ ] Text contrast 4.5:1 checked

### 设计变量

```css
--blur-amount: 15px, --glass-opacity: 0.15, --border-color: rgba(255,255,255,0.2), --background: vibrant color, --text-color: light/dark based on BG
```

## 4. 配色令牌

（Photography Studio）

| 令牌 | 色值 |
|---|---|
| Primary | #18181B |
| Secondary | #27272A |
| Accent | #F8FAFC |
| Background | #000000 |
| Foreground | #FAFAFA |
| Card | #0C0C0C |
| Muted | #181818 |
| Border | #3F3F46 |
| Ring | #FFFFFF |

Pure black + white contrast

## 5. 字体搭配

- **组合**：Friendly SaaS（标题 Plus Jakarta Sans / 正文 Plus Jakarta Sans）
- 气质：friendly, modern, saas, clean, approachable, professional
- 中文适配：标题字体只覆盖拉丁字符，中文正文回落到系统字体栈；Google Fonts 需自托管或确认网络可达。
- 备注：Single versatile font. Modern alternative to Inter.

## 6. 页面结构（落地页模式）

**Hero + Features + CTA**

- 区块顺序：Hero with headline/image > Value prop > Key features (3-5) > CTA section > Footer
- 主 CTA 位置：Hero (sticky) + Bottom
- 配色策略：Hero: Brand primary or vibrant. Features: Card bg #FAFAFA. CTA: Contrasting accent color
- 转化要点：Deep CTA placement. For CTA label text, verify at least 4.5:1 against the button fill; use 7:1 only when the product explicitly targets AAA normal-text contrast. Keep focus and component boundaries independently visible. Disable hero parallax under reduced motion and render its static final state.

## 7. 动效

- 类型：Stagger List（Standard档）
- 触发/时长/缓动：load or scroll / 300-450ms / back.out(1.4)

```js
gsap.from('.grid-item', { opacity: 0, scale: 0.92, y: 16, duration: 0.4, stagger: { each: 0.06, from: 'start', grid: 'auto' }, ease: 'back.out(1.4)' });
```

- 应做：Combine with from: 'center' for a bento-grid layout to draw the eye inward first
- 避免：Don't use back.out on dense data tables; the overshoot reads as sloppy on informational UI

## 8. 反模式（禁止项）

- ❌ Excessive animation
- ❌ Dark mode by default

## 9. 本地强制规则

- 动效默认强制开启（老板 2026-10-26 规则）：不通过 prefers-reduced-motion / matchMedia 自动关闭、隐藏或缩短动效；仅页面隐藏、离屏、卸载及打印时可暂停或清理，重新可见后恢复。
- 中文正文优先系统字体栈；Google Fonts 需自托管或确认可达后再用。
- 界面文案与交付说明默认简体中文；源码文件名与配置键保持英文。
