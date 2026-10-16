# EqualLoud 2.2

## 🇬🇧 English

A release about **putting you in control**: every knob that used to be a
hardcoded constant is now a setting, and presets are yours to define.

### New

- **Max boost / max cut (Pro panel)** — Bound how far the balancer may push
  quiet content up (0…+24 dB) or pull loud content down (0…−60 dB). Lower the
  boost cap to keep quiet sources natural; lower the cut cap to stop loud
  sources being squeezed. Defaults preserve the current behaviour exactly.
- **Normalisation strength (Pro panel)** — 100% fully equalises every tab;
  lower values apply only part of each correction, so content approaches the
  target without ever fully reaching it. Gentler, less "processed" sound.
- **Reaction speed (Pro panel)** — Fast / Normal / Slow rescale how quickly
  gains follow the measurements. Normal is the factory-tuned feel.
- **True-Peak ceiling (Pro panel)** — The output-protection ceiling (−1 dBTP
  per EBU R128 by default, −10…0 adjustable) is finally a slider. The Pro
  panel's clipping indicator follows your ceiling, and the slider's tip
  explains what raising vs. lowering it does.
- **User-defined presets** — Presets are now yours: rename them, attach a
  note (shown in the "?" bubble), delete what you don't need, and create new
  ones from the current target with "＋". Dragging the target slider writes
  back into the active preset live. Factory presets are Streaming (−14) and
  Broadcast (−23); "restore factory presets" re-adds missing ones on the
  options page. Upgraders land on the preset matching their current target.

### Fixed

- **Build guard for Chrome i18n keys** — a locale key Chrome's i18n rejects
  now fails the build instead of shipping a dist Chrome silently refuses to
  load.

### Upgrading

- Storage schema v3 (automatic on load): existing targets keep working — a
  v2 record (2.1.0) gains the pro-setting defaults and the factory preset
  list, with the active preset derived from your current target.

### Verification

- Full release gate green: type-check, lint, unit tests, LUFS
  accuracy (golden-reference) suite, build

---

## 🇨🇳 中文

这个版本的主题是**把控制权交给你**：过去写死在代码里的每个参数都变成了
可调设置，预设也由你来定义。

### 新增

- **最大提升 / 最大衰减（专业面板）** — 限制均衡器把安静内容提升
  （0…+24 dB）或把响亮内容压低（0…−60 dB）的幅度。调低提升上限让安静
  素材保持自然音量；调低衰减上限避免响亮素材被压得太狠。默认值与现有
  行为完全一致，升级无感知。
- **归一化强度（专业面板）** — 100% 完全拉平所有标签页；调低后每次只
  修正所需响度差的一部分，内容逐渐接近但不会完全到达目标——听感更
  温和、更少"被处理过"的痕迹。
- **反应速度（专业面板）** — 快 / 标准 / 慢三档，改变增益跟随测量变化
  的快慢。标准为出厂调优的手感。
- **真峰值上限（专业面板）** — 输出保护上限（默认 −1 dBTP，符合 EBU
  R128；可在 −10…0 调整）终于做成了滑块。专业面板的削波指示灯跟随你
  设置的上限，滑块的提示气泡解释了调高/调低各自的听感效果。
- **用户自定义预设** — 预设归你所有：重命名、写说明（显示在 "?" 气泡
  里）、删除不需要的、用 "＋" 从当前目标新建。拖动目标滑块会实时写回
  当前使用的预设。出厂预设为流媒体（−14）和广播（−23）；选项页可
  "恢复出厂预设"。升级用户会落在与当前目标匹配的预设上。

### 修复

- **Chrome i18n 键名构建守卫** — Chrome 拒绝的 locale 键现在会让构建
  直接失败，而不是产出一个 Chrome 静默拒绝加载的安装包。

### 升级说明

- 存储结构升级到 v3（加载时自动完成）：现有目标不受影响——2.1.0 的
  v2 记录会补上专业设置的默认值和出厂预设列表，当前使用的预设由你
  现有的目标值自动推导。

### 验证

- 完整发版门槛全绿：类型检查、lint、单元测试、LUFS 精度（黄金参考）
  套件、构建
