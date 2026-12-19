import { x25519 } from '@noble/curves/ed25519.js'
import { p256 } from '@noble/curves/nist.js'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import { bytesToHex, hexToBytes } from './auth-token.js'
import type {
  SealedSecret,
  SecretApproval,
  SecretRequestDescriptor,
  VaultPairingOffer,
} from '../types/secrets.js'

/**
 * Crypto for secret requests. Shared by the vault, the agent and the phone so
 * all three compute exactly the same bytes. See types/secrets.ts for the flow.
 */

const enc = new TextEncoder()
const dec = new TextDecoder()

// ── Canonical JSON + hashes ───────────────────────────────────────────────────

/**
 * Deterministic JSON: object keys sorted, no whitespace. Only plain data:
 * strings, finite numbers, booleans, null, arrays and plain objects.
 * `undefined` object values are dropped, like JSON.stringify.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite number')
      return JSON.stringify(value)
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) throw new Error('canonicalJson: not a plain object')
      const obj = value as Record<string, unknown>
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
    }
    default:
      throw new Error(`canonicalJson: unsupported type ${typeof value}`)
  }
}

export function sha256Hex(data: Uint8Array | string): string {
  return bytesToHex(sha256(typeof data === 'string' ? enc.encode(data) : data))
}

/** Hash that identifies a request. The phone signs it; the vault checks it. */
export function secretRequestHash(descriptor: SecretRequestDescriptor): string {
  return sha256Hex(`pocketdev-secret-request-v1\n${canonicalJson(descriptor)}`)
}

/** Bytes the vault signs (Ed25519) to vouch for a request. */
export function vaultRequestSigningMessage(requestHash: string): Uint8Array {
  return enc.encode(`pocketdev-vault-request-v1\n${requestHash}`)
}

/** Short id for a key: the first 16 hex chars of SHA-256 of the key bytes. */
export function keyFingerprint(publicKeyHex: string): string {
  return sha256Hex(hexToBytes(publicKeyHex)).slice(0, 16)
}

export const vaultKeyId = keyFingerprint
export const approvalKeyId = keyFingerprint

/** `ab12cd34ef567890` → `ab12 cd34 ef56 7890`, for people to compare. */
export function formatFingerprint(fingerprint: string): string {
  return fingerprint.match(/.{1,4}/g)?.join(' ') ?? fingerprint
}

/** `sr_` + 32 random hex chars. */
export function newSecretRequestId(): string {
  return `sr_${bytesToHex(randomBytes(16))}`
}

// ── Sealing secrets to the vault ──────────────────────────────────────────────

export interface BoxKeypair {
  publicKey: string
  privateKey: string
}

export function generateBoxKeypair(): BoxKeypair {
  const privateKey = x25519.utils.randomSecretKey()
  return { publicKey: bytesToHex(x25519.getPublicKey(privateKey)), privateKey: bytesToHex(privateKey) }
}

export function boxPublicKey(privateKeyHex: string): string {
  return bytesToHex(x25519.getPublicKey(hexToBytes(privateKeyHex)))
}

function sealKey(shared: Uint8Array, epk: Uint8Array, recipientPub: Uint8Array): Uint8Array {
  const salt = new Uint8Array(epk.length + recipientPub.length)
  salt.set(epk, 0)
  salt.set(recipientPub, epk.length)
  return hkdf(sha256, shared, salt, enc.encode('pocketdev-sealed-secret-v1'), 32)
}

/** Seal `plaintext` so only the holder of `recipientPubHex`'s private key can open it. */
export function sealSecret(plaintext: string, recipientPubHex: string, requestHash: string): SealedSecret {
  const recipientPub = hexToBytes(recipientPubHex)
  const ephemeral = x25519.utils.randomSecretKey()
  const epk = x25519.getPublicKey(ephemeral)
  const key = sealKey(x25519.getSharedSecret(ephemeral, recipientPub), epk, recipientPub)
  const nonce = randomBytes(24)
  const ct = xchacha20poly1305(key, nonce, enc.encode(requestHash)).encrypt(enc.encode(plaintext))
  key.fill(0)
  ephemeral.fill(0)
  return { v: 1, epk: bytesToHex(epk), nonce: bytesToHex(nonce), ct: bytesToHex(ct) }
}

/** Open a sealed secret. Throws if it was sealed to another key, for another request, or altered. */
export function openSealedSecret(
  sealed: SealedSecret,
  recipientPrivHex: string,
  requestHash: string,
): string {
  if (sealed.v !== 1) throw new Error('unsupported sealed secret version')
  const priv = hexToBytes(recipientPrivHex)
  const recipientPub = x25519.getPublicKey(priv)
  const epk = hexToBytes(sealed.epk)
  const key = sealKey(x25519.getSharedSecret(priv, epk), epk, recipientPub)
  try {
    const pt = xchacha20poly1305(key, hexToBytes(sealed.nonce), enc.encode(requestHash)).decrypt(hexToBytes(sealed.ct))
    const text = dec.decode(pt)
    pt.fill(0)
    return text
  } finally {
    key.fill(0)
    priv.fill(0)
  }
}

export function sealedSecretDigest(sealed: SealedSecret): string {
  return sha256Hex(canonicalJson(sealed))
}

// ── Approval signatures (P-256, made by the phone's Secure Enclave) ───────────

export type SecretApprovalFields = Pick<SecretApproval, 'requestId' | 'requestHash' | 'decision' | 'sealed' | 'signedAt'>

/** Bytes the phone signs. Covers the request, the decision and the exact sealed secret. */
export function secretApprovalMessage(a: SecretApprovalFields): Uint8Array {
  const sealed = a.sealed ? sealedSecretDigest(a.sealed) : '-'
  return enc.encode(
    `pocketdev-secret-approval-v1\n${a.requestId}\n${a.requestHash}\n${a.decision}\n${sealed}\n${a.signedAt}`,
  )
}

/** Verify a DER ECDSA P-256/SHA-256 signature, as iOS SecKeyCreateSignature makes it. */
export function verifyP256Der(signatureHex: string, message: Uint8Array, publicKeyHex: string): boolean {
  try {
    return p256.verify(hexToBytes(signatureHex), message, hexToBytes(publicKeyHex), { format: 'der', lowS: false })
  } catch {
    return false
  }
}

export function verifySecretApproval(approval: SecretApproval, approvalPubHex: string): boolean {
  return verifyP256Der(approval.signature, secretApprovalMessage(approval), approvalPubHex)
}

/** True for a 65-byte uncompressed P-256 point that is on the curve. */
export function isValidP256PublicKey(hex: string): boolean {
  try {
    if (!/^04[0-9a-f]{128}$/.test(hex)) return false
    p256.Point.fromHex(hex).assertValidity()
    return true
  } catch {
    return false
  }
}

// ── Pairing ───────────────────────────────────────────────────────────────────

export interface VaultPairingMacFields {
  pairingId: string
  vaultSignPub: string
  vaultBoxPub: string
  approvalPub: string
}

/** HMAC-SHA256 with the one-time pairing secret. `role` keeps the two directions apart. */
export function vaultPairingMac(secretHex: string, role: 'phone' | 'vault', f: VaultPairingMacFields): string {
  const msg = `pocketdev-vault-pair-v1\n${role}\n${f.pairingId}\n${f.vaultSignPub}\n${f.vaultBoxPub}\n${f.approvalPub}`
  return bytesToHex(hmac(sha256, hexToBytes(secretHex), enc.encode(msg)))
}

/** Constant-time comparison of two hex strings. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

const PAIR_URL_PREFIX = 'pocketdev://vault-pair?'
const hexOf = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`)

/** Compact URL for the QR code: `pocketdev://vault-pair?v=1&id=…&s=…&sp=…&bp=…&e=…&h=…`. */
export function encodeVaultPairingOffer(offer: VaultPairingOffer): string {
  const params: [string, string][] = [
    ['v', String(offer.v)],
    ['id', offer.pairingId],
    ['s', offer.secret],
    ['sp', offer.vaultSignPub],
    ['bp', offer.vaultBoxPub],
    ['e', String(offer.expiresAt)],
    ['h', offer.host],
  ]
  return PAIR_URL_PREFIX + params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
}

/** Parse a scanned QR code. Returns null for anything that isn't a valid offer. */
export function decodeVaultPairingOffer(text: string): VaultPairingOffer | null {
  if (!text.startsWith(PAIR_URL_PREFIX)) return null
  try {
    const q: Record<string, string> = {}
    for (const part of text.slice(PAIR_URL_PREFIX.length).split('&')) {
      const i = part.indexOf('=')
      if (i > 0) q[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1))
    }
    const expiresAt = Number(q.e)
    if (
      q.v !== '1' ||
      !hexOf(32).test(q.id ?? '') ||
      !hexOf(64).test(q.s ?? '') ||
      !hexOf(64).test(q.sp ?? '') ||
      !hexOf(64).test(q.bp ?? '') ||
      !Number.isSafeInteger(expiresAt) ||
      typeof q.h !== 'string' || q.h.length === 0 || q.h.length > 255
    ) return null
    return { v: 1, pairingId: q.id!, secret: q.s!, vaultSignPub: q.sp!, vaultBoxPub: q.bp!, expiresAt, host: q.h }
  } catch {
    return null
  }
}
