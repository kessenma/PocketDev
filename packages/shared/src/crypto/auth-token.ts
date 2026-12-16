import * as ed from '@noble/ed25519'
import './ed25519.js'

/**
 * Device auth tokens (the `Authorization: PocketDev <base64 JSON>` header).
 *
 * v1 (legacy): `{ deviceId, timestamp, signature }`, signature over `String(timestamp)`.
 *   A captured header can be replayed for as long as the timestamp is inside the
 *   server's window, and the signature is not bound to the device id.
 *
 * v2: `{ v: 2, deviceId, timestamp, nonce, signature }`, signature over
 *   authTokenMessageV2(). The server accepts each (deviceId, nonce) once, so a
 *   captured header can't be reused, and once a device has sent a v2 token the
 *   server stops accepting v1 tokens from it.
 */
export const AUTH_TOKEN_VERSION = 2

/** How far a token's timestamp may be from the server clock, either way. */
export const AUTH_MAX_SKEW_MS = 30_000

export interface AuthTokenV1 {
  v?: 1
  deviceId: string
  timestamp: number
  signature: string
}

export interface AuthTokenV2 {
  v: 2
  deviceId: string
  timestamp: number
  nonce: string
  signature: string
}

export type AuthToken = AuthTokenV1 | AuthTokenV2

/** Bytes a v2 token signs. Domain-separated so a signature can't be reused for anything else. */
export function authTokenMessageV2(deviceId: string, timestamp: number, nonce: string): Uint8Array {
  return new TextEncoder().encode(`pocketdev-auth-v2\n${deviceId}\n${timestamp}\n${nonce}`)
}

/** 128-bit random nonce, hex encoded. */
export function randomNonceHex(byteLength = 16): string {
  return bytesToHex(ed.etc.randomBytes(byteLength))
}

const NONCE_RE = /^[0-9a-f]{32,128}$/

/** Parse the header value. Returns null for anything malformed. */
export function parseAuthToken(authHeader: string | null | undefined): AuthToken | null {
  if (!authHeader) return null
  let raw: unknown
  try {
    const token = authHeader.replace(/^PocketDev\s+/i, '')
    raw = JSON.parse(base64ToString(token))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Record<string, unknown>
  if (typeof t.deviceId !== 'string' || !t.deviceId) return null
  if (typeof t.timestamp !== 'number' || !Number.isFinite(t.timestamp)) return null
  if (typeof t.signature !== 'string' || !/^[0-9a-f]+$/i.test(t.signature)) return null

  if (t.v === 2) {
    if (typeof t.nonce !== 'string' || !NONCE_RE.test(t.nonce)) return null
    return { v: 2, deviceId: t.deviceId, timestamp: t.timestamp, nonce: t.nonce, signature: t.signature }
  }
  if (t.v === undefined || t.v === 1) {
    return { deviceId: t.deviceId, timestamp: t.timestamp, signature: t.signature }
  }
  return null
}

/** Bytes the token's signature covers. */
export function authTokenSignedMessage(token: AuthToken): Uint8Array {
  return token.v === 2
    ? authTokenMessageV2(token.deviceId, token.timestamp, token.nonce)
    : new TextEncoder().encode(String(token.timestamp))
}

export function encodeAuthHeader(token: AuthToken): string {
  return `PocketDev ${stringToBase64(JSON.stringify(token))}`
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('hex string has odd length')
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    const byte = parseInt(hex.substring(i * 2, i * 2 + 2), 16)
    if (Number.isNaN(byte)) throw new Error('invalid hex')
    bytes[i] = byte
  }
  return bytes
}

// Plain base64 so this runs unchanged in Bun and React Native (no Buffer / atob needed).
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function stringToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!, b1 = bytes[i + 1], b2 = bytes[i + 2]
    out += B64[b0 >> 2]
    out += B64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)]
    out += b1 === undefined ? '=' : B64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)]
    out += b2 === undefined ? '=' : B64[b2 & 63]
  }
  return out
}

function base64ToString(b64: string): string {
  const clean = b64.replace(/[\s=]+$/g, '').replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*$/.test(clean)) throw new Error('invalid base64')
  const bytes: number[] = []
  let buf = 0
  let bits = 0
  for (const ch of clean) {
    buf = (buf << 6) | B64.indexOf(ch)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buf >> bits) & 0xff)
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}
