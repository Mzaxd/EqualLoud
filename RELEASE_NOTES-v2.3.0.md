# EqualLoud 2.3

## 🇬🇧 English

A major release combining **everyday convenience** (per-site rules, Night Mode, keyboard shortcuts, iframe & Shadow DOM coverage) with a **next-generation adaptive audio engine** featuring a 5 ms True-Peak lookahead limiter.

### New

- **Per-site rules (Allowlist / Blocklist)** — Exclude specific domains (e.g. DAWs or music players) or switch to allowlist mode from the popup or Options page.
- **Night Mode** — One-tap consumer profile overlay that tames loud dynamics without overwriting your presets or Pro settings; toggling it off restores your exact previous settings.
- **Keyboard shortcuts** — `Alt+Shift+E` to toggle global balancing, `Alt+Shift+B` to bypass the current tab (customizable in `chrome://extensions/shortcuts`).
- **`all_frames` & Shadow DOM support** — Automatically discovers and balances `<audio>` / `<video>` elements inside embedded iframes and open Shadow DOM trees.
- **Interactive onboarding** — First-install guide walking through live LUFS balancing and key controls.
- **Adaptive loudness controller & LRA-aware dynamics** — Dual-timescale loudness control with noise gating and LRA-adaptive dynamics for smoother transitions across speech, music, and quiet passages without pumping.
- **5 ms True-Peak lookahead limiter (`AudioWorklet`)** — Dedicated lookahead limiter worklet keeping output peaks cleanly below the True-Peak ceiling (worst-case True-Peak reduced to −1.15 dBTP in perceptual evaluation) while cutting startle spikes.

### Fixed

- **Stereo True-Peak isolation** — Prevented cross-channel peak interference in the LUFS processor.
- **LRA gate, migration write-back, fallback restore & pause heartbeat** — Fixed edge cases in LRA gating, storage migration persistence, fallback gain restoration, and paused-tab heartbeats.

### Upgrading

- Storage schema v4 (automatic and idempotent on load): existing v3 (2.2.0) settings and user presets are preserved and extended with per-site rules and Night Mode state.

### Verification

- Release gate green: `type-check`, `lint`, `test:unit` (29 files / 385 tests), `test:eval` (8 files / 43 tests), `build`, and `verify:dist`.

---

## 🇨🇳 中文

这是一个兼顾**日常易用性**（站点级规则、夜间模式、快捷键、iframe 与 Shadow DOM 覆盖）与**新一代自适应音频引擎**（搭载 5 ms True-Peak 前瞻限幅器）的重大版本。

### 新增

- **站点级规则（黑名单 / 白名单）** — 支持在弹窗或选项页中将特定域名设为直通（如网页 DAW、音乐播放器），或切换为仅对指定站点生效的白名单模式。
- **夜间模式（Night Mode）** — 一键开启的晚间听感模式，在不覆盖你原有预设与专业参数的前提下收紧大动态；关闭后精确恢复先前的设置。
- **全局快捷键** — `Alt+Shift+E` 切换全局均衡开关，`Alt+Shift+B` 切换当前标签页直通（可在 `chrome://extensions/shortcuts` 自定义）。
- **`all_frames` 与 Shadow DOM 支持** — 自动发现并均衡嵌套 iframe 及开放 Shadow DOM 中的 `<audio>` / `<video>` 元素。
- **交互式新手引导** — 首次安装时提供可交互的引导页，直观体验实时 LUFS 均衡与核心操作。
- **自适应响度控制器与 LRA 自适应动态** — 双时间尺度控制结合噪声门限与 LRA 自适应动态，在人声、音乐与静音段落之间过渡更平滑，减少呼吸效应。
- **5 ms True-Peak 前瞻限幅器（`AudioWorklet`）** — 独立前瞻限幅器 Worklet，将输出真峰值稳定压制在上限以下（感知评测中最坏 True-Peak 降至 −1.15 dBTP），显著降低突响冲击。

### 修复

- **立体声 True-Peak 隔离** — 修复 LUFS 处理器中声道间的峰值串扰。
- **LRA 门限、迁移回写、Fallback 恢复与暂停心跳** — 修复 LRA 门限边界、存储迁移持久化、降级增益恢复以及暂停标签页心跳的边缘问题。

### 升级说明

- 存储结构自动升级至 v4（加载时幂等迁移）：完整保留 2.2.0（v3）的所有专业参数与自定义预设，并补充站点规则与夜间模式状态。

### 验证

- 发版门禁全绿：`type-check`、`lint`、`test:unit`（29 文件 / 385 用例）、`test:eval`（8 文件 / 43 用例）、`build` 与 `verify:dist`。
