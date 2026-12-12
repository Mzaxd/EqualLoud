import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SAMPLES_DIR = join(ROOT, 'eval', 'audio-samples')

function printUsage() {
  console.log(
    'Usage: pnpm sample:import <input-media> [--name <slug>] [--start <sec>] [--dur <sec>]',
  )
}

function parseArgs(argv) {
  let inputPath = ''
  let name = ''
  let startSec = null
  let durSec = 25

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--name' && argv[i + 1]) {
      name = argv[++i]
    } else if (arg === '--start' && argv[i + 1]) {
      startSec = Number(argv[++i])
    } else if (arg === '--dur' && argv[i + 1]) {
      durSec = Number(argv[++i])
    } else if (arg === '--help' || arg === '-h') {
      printUsage()
      process.exit(0)
    } else if (!arg.startsWith('-') && !inputPath) {
      inputPath = arg
    }
  }
  return { inputPath, name, startSec, durSec }
}

function sanitizeSlug(raw) {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function summarizeWav(wavPath) {
  const buf = readFileSync(wavPath)
  if (
    buf.length < 44 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error(`Invalid WAV container: ${wavPath}`)
  }

  let offset = 12
  let audioFormat = 0
  let channels = 0
  let sampleRate = 48000
  let bitsPerSample = 16
  let dataStart = 0
  let dataSize = 0

  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'fmt ') {
      audioFormat = buf.readUInt16LE(offset + 8)
      channels = buf.readUInt16LE(offset + 10)
      sampleRate = buf.readUInt32LE(offset + 12)
      bitsPerSample = buf.readUInt16LE(offset + 22)
    } else if (id === 'data') {
      dataStart = offset + 8
      dataSize = Math.min(size, buf.length - dataStart)
      break
    }
    offset += 8 + size + (size % 2)
  }

  if (!dataStart || (audioFormat !== 1 && audioFormat !== 3) || channels < 1) {
    throw new Error(`Unsupported WAV format (${audioFormat}/${bitsPerSample}-bit): ${wavPath}`)
  }

  const bytesPerSample = bitsPerSample / 8
  const frames = Math.floor(dataSize / (channels * bytesPerSample))
  let sumSq = 0
  let peak = 0
  const totalSamples = frames * channels

  for (let i = 0; i < totalSamples; i++) {
    const pos = dataStart + i * bytesPerSample
    let s = 0
    if (audioFormat === 3 && bitsPerSample === 32) {
      s = buf.readFloatLE(pos)
    } else if (bitsPerSample === 16) {
      s = buf.readInt16LE(pos) / 32768
    } else if (bitsPerSample === 32) {
      s = buf.readInt32LE(pos) / 2147483648
    }
    sumSq += s * s
    const a = Math.abs(s)
    if (a > peak) peak = a
  }

  const rmsDb = totalSamples > 0 && sumSq > 0 ? 10 * Math.log10(sumSq / totalSamples) : -Infinity
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity
  const durSec = frames / sampleRate
  return { channels, sampleRate, bitsPerSample, durSec, rmsDb, peakDb }
}

const { inputPath, name, startSec, durSec } = parseArgs(process.argv.slice(2))
if (!inputPath) {
  printUsage()
  process.exit(1)
}

const srcPath = resolve(process.cwd(), inputPath)
if (!existsSync(srcPath)) {
  console.error(`Input file not found: ${srcPath}`)
  process.exit(1)
}

mkdirSync(SAMPLES_DIR, { recursive: true })
const rawBase = basename(srcPath, extname(srcPath))
const slug = sanitizeSlug(name || rawBase) || 'sample'
const outWav = join(SAMPLES_DIR, `${slug}.wav`)

if (extname(srcPath).toLowerCase() === '.wav' && startSec === null) {
  copyFileSync(srcPath, outWav)
} else {
  const ffArgs = ['-y', '-v', 'error']
  if (startSec !== null && Number.isFinite(startSec) && startSec >= 0) {
    ffArgs.push('-ss', String(startSec))
  }
  if (Number.isFinite(durSec) && durSec > 0) {
    ffArgs.push('-t', String(Math.min(30, durSec)))
  }
  ffArgs.push('-i', srcPath, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', outWav)
  const res = spawnSync('ffmpeg', ffArgs, { encoding: 'utf8' })
  if (res.error) {
    if (res.error.code === 'ENOENT') {
      console.error(
        'ffmpeg is required to transcode non-WAV inputs. Install via: brew install ffmpeg',
      )
    } else {
      console.error(`ffmpeg failed: ${res.error.message}`)
    }
    process.exit(1)
  }
  if (res.status !== 0) {
    console.error(`ffmpeg exited with code ${res.status}: ${res.stderr}`)
    process.exit(1)
  }
}

const stats = summarizeWav(outWav)
console.log(
  `Imported ${outWav}\n  duration=${stats.durSec.toFixed(2)}s rate=${stats.sampleRate}Hz ch=${stats.channels} bits=${stats.bitsPerSample} rms=${stats.rmsDb.toFixed(1)} dBFS samplePeak=${stats.peakDb.toFixed(1)} dBFS`,
)
