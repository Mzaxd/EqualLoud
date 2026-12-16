# EqualLoud 3.0.0

## 🇬🇧 English

A milestone release combining a **complete brand & onboarding redesign**, **scheduled Night Mode automation**, and **important site-compatibility & packaging upgrades** — built on the ITU-R BS.1770 / EBU R128 engine.

### New

- **Brand & Onboarding Redesign** — New Warm Night-Light squircle icon (with pixel-aligned 16px/32px toolbar variants), redesigned bilingual README/store showcase, and a rebuilt 3-step interactive Onboarding:
  - Step 1: Defaults to **OFF** so you hear the raw loudness gap first (e.g. unmastered phone-shot clips vs. quiet speech), with live `AnalyserNode` meter bars converging onto `−14 LUFS` when switched **ON**.
  - Step 2: Structured 100% on-device privacy cards plus a starter preference picker (Streaming `−14 LUFS` vs. Scheduled Night Mode).
  - Step 3: Chrome toolbar pin diagram, one-click reload for open audio tabs, and global shortcut cards.
- **Scheduled Night Mode (`Alt+Shift+N`)** — Automatically switches to `−18 LUFS · Fast` during your chosen quiet hours (e.g. `22:00–07:00`) and losslessly restores your previous preset afterwards, with a dedicated `NightSchedule` section in Settings.
- **CRX3 + ZIP Dual Release Packaging** — `pnpm build` now outputs both `equalloud-v3.0.0.zip` and signed `equalloud-v3.0.0.crx`.

### Fixed

- **Zhihu CORS media upgrade** — Probes and upgrades CORS-capable cross-origin media elements so Web Audio balancing attaches cleanly without muting.
- **Bilibili seamless replacement double-audio** — Properly detaches superseded `<video>` elements during seamless player swaps.
- **6-locale manifest parity** — Completed `commands.toggleNightMode` translations across `en`, `zh_CN`, `ja`, `de`, `ko`, and `es`.

### Verification

- Release gate green: `type-check`, `lint`, `test:unit` (31 files / 414 tests), `test:eval` (8 files / 43 tests), `e2e/surfaces.spec.ts` (3 tests), `build`, and `verify:dist`.

---

## 🇨🇳 中文

这是一个集**品牌视觉与新手引导全面焕新**、**深夜防吵定时自动化**以及**网站兼容性与打包升级**于一体的里程碑版本，继续基于 ITU-R BS.1770 / EBU R128 广播级响度引擎打造。

### 新增

- **品牌视觉与 Onboarding 全面重设计** — 全新「暖夜灯」圆角琥珀金图标（针对 16px/32px 工具栏单独做了像素对齐优化）、全新中英文 README 与商店视觉物料，以及重构的 3 步交互式新手引导：
  - 第 1 步：默认处于**关态**，先直观感受手机直拍视频/广告与轻声播客的原声落差，再一键打开开关，搭配 `AnalyserNode` 实时动态电平条收敛至 `−14 LUFS`。
  - 第 2 步：清晰的 100% 本地隐私承诺卡片 + 起步偏好双选（标准流媒体 `−14 LUFS` 或深夜自动防吵定时）。
  - 第 3 步：Chrome 工具栏固定示意图、一键刷新已打开的音频标签按钮与全局快捷键卡片。
- **深夜防吵定时自动化（`Alt+Shift+N`）** — 支持在设置页配置夜间自动开启时段（如 `22:00–07:00`），自动切换至 `−18 LUFS · 快速响应` 并于清晨无损恢复原有预设。
- **CRX3 + ZIP 双包构建** — `pnpm build` 自动产出 `equalloud-v3.0.0.zip` 与签名后的 `equalloud-v3.0.0.crx`。

### 修复

- **知乎跨域媒体 CORS 探测升级** — 探测并升级支持 CORS 的跨域媒体元素，顺利接入 Web Audio 均衡处理。
- **B 站无缝切源双声修复** — 播放器无缝替换视频源时正确卸载旧 `<video>` 元素，避免出现双重声音。
- **6 国语言补齐** — 为 `ja` / `de` / `ko` / `es` 补全 `commands.toggleNightMode` 快捷键文案。

### 验证

- 发版门禁全绿：`type-check`、`lint`、`test:unit`（31 文件 / 414 用例）、`test:eval`（8 文件 / 43 用例）、`e2e/surfaces.spec.ts`（3 用例）、`build` 与 `verify:dist`。
