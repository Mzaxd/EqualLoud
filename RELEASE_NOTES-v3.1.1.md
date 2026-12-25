# EqualLoud 3.1.1

## English

- **Bilibili playback** — Fixed a case where a replaced video could start playing audio again after switching tabs or changing quality. Pausing the current player now silences both streams in that case.
- **Bilibili Live** — Quiet background audio stays at the established gain during extended breaks, including when the stream reloads.
- **Gain lock** — A locked tab keeps its gain when the extension's background worker restarts or the page replaces its player.
- **Volume recovery** — Turning balancing off, bypassing a tab, or excluding a site now smoothly restores 0 dB gain, even after a large volume cut.

No new permissions or settings. Thanks to the reporter of [#7](https://github.com/Mzaxd/EqualLoud/issues/7) for the detailed reproduction steps.

## 简体中文

- **B 站视频** — 修复切回标签页或切换画质后，旧播放器可能再次出声、暂停后仍有声音的问题。
- **B 站直播** — 主播暂离、只剩低音量背景声时，保持原有增益，减少切换画质后背景音乐突然变响的情况。
- **标签页增益锁定** — 扩展后台重启或网页替换播放器后，继续使用已锁定的增益。
- **音量恢复** — 关闭均衡、旁路单个标签页或排除网站时，即使之前大幅压低了音量，增益也会平滑恢复到 0 dB。

本次更新无需新增权限或调整设置。感谢 [#7](https://github.com/Mzaxd/EqualLoud/issues/7) 的反馈者提供详细复现步骤。
