# Real-World Audio Sample Corpus (`eval/audio-samples/`)

Drop real 15–30 second clips from Bilibili, YouTube, podcasts, anime, or movies here so `pnpm bench:algo` automatically measures EqualLoud against your real listening edge cases (`.wav` files are gitignored).

## Quick Import

```bash
# Convert any video/audio file (mp4, mkv, webm, mp3, m4a, flac, wav) to 48 kHz 16-bit WAV
pnpm sample:import ~/Downloads/bilibili-vlog.mp4 --start 15 --dur 25 --name vlog-jump
```

Or with `ffmpeg` directly:

```bash
ffmpeg -y -ss 15 -t 25 -i input.mp4 -ac 2 -ar 48000 -c:a pcm_s16le eval/audio-samples/vlog-jump.wav
```

## Optional Sidecar Annotations (`<name>.json`)

You can place a matching `<name>.json` beside `<name>.wav` to annotate speech/pause windows, cuts, or dynamic expectations:

```json
{
  "category": "Bilibili Vlog",
  "description": "Soft commentary followed by sudden meme clip",
  "targetLufs": -14,
  "speechWindows": [[0, 8], [10, 20]],
  "pauseWindows": [[8, 10]],
  "cutEvents": [{ "tSec": 10, "kind": "loud-cut" }],
  "expectedLraMinRatio": 0.65
}
```

## Evaluate & Listen A/B

```bash
pnpm bench:algo
# Open eval/reports/report.html in Chrome to inspect gain curves and hear v2.3 vs v2.5 WAV A/B players
```
