# EqualLoud 3.1.0

## 🇬🇧 English

A feature-packed release introducing **Per-Tab Gain Lock**, **Same-URL Stream Refresh Resilience**, **Mono Mixdown & L/R Channel Balance**, **Per-Site Target LUFS**, and **DRM / CORS Fallback Badges**.

### New

- **Per-Tab Gain Lock (#7)** — Click the padlock icon on any playing tab in the popup to pin its current gain. Locked tabs freeze adaptive loudness tracking and remain immune to audio stream refreshes (such as background quality drops on livestreams), without affecting automatic balancing on other tabs.
- **Mono Mixdown & L/R Channel Balance** — Available in both the Pro panel and Options page: collapse stereo/multi-channel audio to centered mono or fine-tune left/right balance (`−100%` to `+100%`).
- **Per-Site Target LUFS Overrides** — Assign a dedicated target LUFS to specific domains in Site Rules (automatically overridden by Night Mode when active).
- **DRM / CORS Fallback Badges** — Clearly display `DRM` or `CORS` badges with actionable tooltips in the tab list when a site restricts Web Audio capture to attenuation-only mode.
- **6-Language UI Parity** — Full translations across English, Simplified Chinese, Japanese, Korean, German, and Spanish.

### Fixed

- **Same-URL Audio Refresh Soft-Reset** — When a live stream or video switches quality on the same URL (`loadstart`/`emptied`), the controller now performs a soft reset that retains its `programLufs` prior instead of cold-starting and abruptly boosting quiet background music.

### Verification

- Release gate green: `type-check`, `lint`, `test:unit` (31 files / 448 tests), `test:eval` (8 files / 43 tests), `build`, and `verify:dist`.

---

## 🇨🇳 中文

本次更新带来 **单标签页锁定增益**、**同页面音频刷新软重置**、**单声道混音与左右声道平衡**、**按网站自定义目标响度** 以及 **DRM / CORS 降级状态标识**。

### 新增

- **单标签页锁定当前增益（#7）** — 在弹窗「正在播放」列表中点击任意标签页右侧的 🔒 图标，即可将当前增益固定下来：停止自适应追踪，同时免疫直播切后台降画质等音频流刷新，且不影响其他标签页正常自动均衡。
- **单声道混音与左右声道平衡** — 在专业面板与设置页新增单声道合并（Mono Mixdown）及左右声道平衡调节，方便单耳佩戴耳机或修复偏音视频。
- **按网站自定义目标响度** — 支持在站点规则中为特定域名单独指定目标 LUFS（深夜防吵模式开启时仍以夜间目标优先）。
- **DRM / CORS 降级徽标** — 当页面受 DRM 或跨域限制降级为仅衰减模式时，在标签页列表清晰显示 `DRM` / `CORS` 标识与提示，不再持续显示「分析中……」。
- **6 国语言完整适配** — 全面补齐中、英、日、韩、德、西六国语言文案。

### 修复

- **同页面音频流刷新软重置** — 同一 URL 下切换清晰度或重新加载音频流时，控制器保留既有响度先验平滑衔接，避免冷启动瞬间将小声 BGM 拉大。

### 验证

- 发版门禁全绿：`type-check`、`lint`、`test:unit`（31 文件 / 448 用例）、`test:eval`（8 文件 / 43 用例）、`build` 与 `verify:dist`。
