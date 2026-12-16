import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
} from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const RELEASE_DIR = join(ROOT, 'release')
const ZIP_PATH = join(RELEASE_DIR, `equalloud-v${pkg.version}.zip`)
const CRX_PATH = join(RELEASE_DIR, `equalloud-v${pkg.version}.crx`)

function encodeVarint(value) {
  const bytes = []
  let v = value >>> 0
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  bytes.push(v)
  return Buffer.from(bytes)
}

function encodeBytesField(fieldNumber, payload) {
  const tag = encodeVarint((fieldNumber << 3) | 2)
  const len = encodeVarint(payload.length)
  return Buffer.concat([tag, len, payload])
}

function loadOrGeneratePrivateKey() {
  const envKey = process.env.CRX_PRIVATE_KEY?.trim()
  if (envKey) {
    const normalized = envKey.includes('\\n') ? envKey.replace(/\\n/g, '\n') : envKey
    return { key: createPrivateKey(normalized), source: 'CRX_PRIVATE_KEY env' }
  }

  const keyPath = process.env.CRX_KEY_PATH
    ? resolve(ROOT, process.env.CRX_KEY_PATH)
    : join(ROOT, '.crx-key.pem')
  if (existsSync(keyPath)) {
    return { key: createPrivateKey(readFileSync(keyPath, 'utf8')), source: keyPath }
  }

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { key: privateKey, source: 'ephemeral RSA-2048 key' }
}

function buildCrx3(zipBytes, privateKey) {
  const publicKeyDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  const crxId = createHash('sha256').update(publicKeyDer).digest().subarray(0, 16)
  const signedHeaderData = encodeBytesField(1, crxId)

  const signedHeaderLen = Buffer.alloc(4)
  signedHeaderLen.writeUInt32LE(signedHeaderData.length, 0)

  const signer = createSign('RSA-SHA256')
  signer.update(Buffer.from('CRX3 SignedData\x00', 'ascii'))
  signer.update(signedHeaderLen)
  signer.update(signedHeaderData)
  signer.update(zipBytes)
  const signature = signer.sign(privateKey)

  const keyProof = Buffer.concat([
    encodeBytesField(1, publicKeyDer),
    encodeBytesField(2, signature),
  ])
  const crxHeader = Buffer.concat([
    encodeBytesField(2, keyProof),
    encodeBytesField(10000, signedHeaderData),
  ])

  const preamble = Buffer.alloc(12)
  preamble.write('Cr24', 0, 'ascii')
  preamble.writeUInt32LE(3, 4)
  preamble.writeUInt32LE(crxHeader.length, 8)

  return Buffer.concat([preamble, crxHeader, zipBytes])
}

if (!existsSync(ZIP_PATH)) {
  console.error(`Missing zip archive at ${ZIP_PATH} (run vite build first)`)
  process.exit(1)
}

const zipBytes = readFileSync(ZIP_PATH)
const { key, source } = loadOrGeneratePrivateKey()
const crxBytes = buildCrx3(zipBytes, key)
writeFileSync(CRX_PATH, crxBytes)

console.log(`Packed CRX3 (${crxBytes.length} bytes, signed with ${source}) -> ${CRX_PATH}`)
