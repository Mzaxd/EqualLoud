# EqualLoud

<p align="center">
  <img src="public/logo@128w.png" width="104" height="104" alt="EqualLoud icon" title="EqualLoud">
</p>

<p align="center">
  <strong>🔊 Automatically balance loudness across every video &amp; audio tab — 100% on-device</strong>
</p>

<p align="center">
  Install and forget. Unmastered phone-shot clips, loud ads, and quiet podcasts automatically converge to one calm LUFS target.<br/>
  Built on ITU-R BS.1770 / EBU R128 · Zero telemetry · MIT Open Source.
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/equalloud/indjkibjlajgngohiclekacackpephan">Chrome Web Store</a>
  &nbsp;·&nbsp;
  <a href="#-english">English</a>
  &nbsp;·&nbsp;
  <a href="#-中文">中文</a>
  &nbsp;·&nbsp;
  <a href="https://mzaxd.github.io/EqualLoud/privacy.html">Privacy Policy</a>
</p>

<p align="center">
  <img src="docs/assets/readme-banner.png" alt="EqualLoud v3.0.0 showcase banner" width="100%" />
</p>

---

## 🇬🇧 English

Ever scroll through phone-shot creator vlogs, YouTube clips, and podcasts, and find yourself reaching for the volume knob every few seconds? Unmastered phone recordings swing wildly — one clip blasts your speakers, the next is barely audible.

**EqualLoud fixes that.** Every audio/video tab you open is automatically brought to one consistent loudness target in the background, with zero interaction — processed 100% locally in your browser's Web Audio graph.

### ✨ Highlights (v3.0.0)

- **Tames unmastered phone-shot & UGC videos** — automatically prevents ear-blasting spikes in personal recordings while lifting whisper-quiet voices so you can always hear clearly.
- **100% automatic** — attaches the moment media starts playing, including embedded `<iframe>` and Shadow DOM players.
- **Broadcast-grade loudness (ITU-R BS.1770 / EBU R128)** — converges tabs to a perceptual LUFS target (default `−14 LUFS`) rather than naive peak scaling.
- **Boost *and* cut** — cleanly lifts quiet podcasts and lectures while attenuating loud ads and spikes.
- **Night Mode & Schedule** — one tap (or `Alt+Shift+N`) switches to `−18 LUFS · Fast` to tame explosions and lift dialogue; optional quiet-hours schedule restores your presets automatically in the morning.
- **Loudness Presets** — instant switches for Streaming (`−14 LUFS`), Broadcast (`−23 LUFS`), plus custom user presets.
- **Pro Metering & 4x True-Peak Limiter** — toggle **Pro** mode to inspect live True Peak (`dBTP`), Integrated Loudness (`LUFS`), and Loudness Range (`LRA`), and tune Max Boost, Max Cut, Normalisation Strength, Reaction Speed, and True-Peak ceiling (default `−1.0 dBTP`).
- **Per-site Blacklist / Whitelist** — exclude any domain in one click from the popup, or switch to whitelist mode in Settings.
- **Per-tab A/B Bypass & Global Shortcuts** — click any playing row (or press `Alt+Shift+B`) for instant before/after comparison; `Alt+Shift+E` toggles global balancing.

<p align="center">
  <img src="docs/assets/en-bidirectional.png" width="49%" alt="Bidirectional gain and A/B bypass" />
  <img src="docs/assets/en-night-rules.png" width="49%" alt="Night Mode and per-site rules" />
</p>

### 📦 Installation

#### Chrome Web Store (Recommended)
Install **EqualLoud** directly from the [Chrome Web Store](https://chromewebstore.google.com/detail/equalloud/indjkibjlajgngohiclekacackpephan) (Chrome, Edge, Brave, Arc, Vivaldi 120+).

<details>
<summary>Manual install from GitHub Release or source (developers)</summary>

1. Download the latest release zip from [GitHub Releases](https://github.com/mzaxd/EqualLoud/releases) and unzip it, or build from source:
   ```bash
   git clone https://github.com/mzaxd/EqualLoud.git
   cd EqualLoud
   pnpm install
   pnpm build
   ```
2. Open `chrome://extensions/` → enable **Developer mode** → **Load unpacked** → select `dist/`.

</details>

#### Development

```bash
pnpm dev          # dev server with HMR for popup / onboarding / options
pnpm test:all     # unit tests + DSP evaluation suite
pnpm test:e2e     # end-to-end tests (Playwright)
pnpm lint         # ESLint --fix
pnpm build        # type-check + production build (dist/ + release/)
```

### 💬 FAQ & Known Limitations

- **Why `<all_urls>`?** Required so balancing works automatically across all sites and embedded players without manual per-site setup. Audio never leaves your device; favicons load via Chrome's local `_favicon/` cache.
- **DRM streams (Netflix HD, Disney+):** Chrome silences `createMediaElementSource` on hardware-DRM media. EqualLoud automatically falls back to native `element.volume` attenuation (cut only, no boost).
- **Pure Web Audio synthesizers (no `<video>`/`<audio>` element):** Rare pages that synthesize audio without media elements are not intercepted.

---

## 🇨🇳 中文

在刷 B站、YouTube、微博/X 上的手机直拍 Vlog、短视频和播客时，是不是总要手忙脚乱拧音量？未经专业混音的个人拍摄作品声音差距极大，上一条突然爆音炸耳，下一条说话又轻得听不清。

**EqualLoud 解决这个问题。** 你打开的每一个音视频标签都会自动被拉平到同一个广播级响度目标，全程后台运行、零繁琐操作、100% 本地处理不上传任何数据。

### ✨ 核心功能（v3.0.0）

- **专治手机直拍与个人作品音量悬殊** —— 看未经过母带处理的个人拍摄视频时，既自动压住突发炸耳爆音，也清晰托起轻声人声。
- **全自动生效** —— 音视频一播放即介入，支持 `iframe` 内嵌播放器与现代 Shadow DOM 播放器。
- **广播级响度算法（ITU-R BS.1770 / EBU R128）** —— 以人耳真实响度（默认 `−14 LUFS`）为基准，而非简单的峰值压缩。
- **既压吵，也提轻** —— 压低刺耳广告的同时，干净抬高轻声播客与网课人声。
- **深夜防吵模式 & 定时自动化** —— 一键（或 `Alt+Shift+N`）切换 `−18 LUFS · 快速` 压住爆炸声、拉起对白，支持设置夜间自动开启与清晨无损恢复。
- **预设与专业响度表** —— 内置流媒体（`−14 LUFS`）/ 广播（`−23 LUFS`）与自定义预设；展开**专业**模式可实时查看真峰值（`dBTP`）、整体响度（`LUFS`）与动态范围（`LRA`），并调节 4x 过采样真峰值限幅器与响应手感。
- **网站黑白名单 & 秒切 A/B 对比** —— 弹窗内一键永久排除网站，设置页支持黑白名单切换；点击任意标签行（或 `Alt+Shift+B`）随时盲听对比处理前后效果。

<p align="center">
  <img src="docs/assets/zh-bidirectional.png" width="49%" alt="双向动态均衡与A/B对比" />
  <img src="docs/assets/zh-night-rules.png" width="49%" alt="深夜防吵模式与网站规则" />
</p>

### 📦 安装

- **Chrome 应用商店（推荐）**：[前往商店安装 EqualLoud](https://chromewebstore.google.com/detail/equalloud/indjkibjlajgngohiclekacackpephan)（支持 Chrome / Edge / Brave / Arc 120+）。
- **开发者本地构建**：`pnpm install && pnpm build`，在 `chrome://extensions/` 加载 `dist/`。

---

## 📄 License

MIT · [@mzaxd](https://github.com/mzaxd)
