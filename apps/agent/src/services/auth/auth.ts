import {
  AUTH_MAX_SKEW_MS,
  authTokenSignedMessage,
  hexToBytes,
  parseAuthToken,
  verify,
} from '@pocketdev/shared/crypto'
import { getDevice, setDeviceAuthVersion, updateDeviceLastSeen } from '../../db/index.ts'

export type AuthFailure =
  | 'missing'
  | 'malformed'
  | 'expired'
  | 'unknown_device'
  | 'legacy_token_rejected'
  | 'bad_signature'
  | 'replayed'

export type AuthResult = { ok: true; deviceId: string } | { ok: false; reason: AuthFailure; deviceId: string | null }

// ─── Replay protection for v2 tokens ─────────────────────
// Each (deviceId, nonce) is accepted once. A token is only valid while its timestamp
// is within AUTH_MAX_SKEW_MS of now, so a nonce only needs remembering until then.
const seenNonces = new Map<string, number>() // key → forget-after (ms)
let lastPrune = 0
const PRUNE_EVERY_MS = 10_000

function pruneNonces(now: number) {
  if (now - lastPrune < PRUNE_EVERY_MS) return
  lastPrune = now
  for (const [key, forgetAfter] of seenNonces) {
    if (forgetAfter <= now) seenNonces.delete(key)
  }
}

/** Test hook. */
export function _resetReplayCache() {
  seenNonces.clear()
  lastPrune = 0
}

/**
 * Verify a `PocketDev <token>` Authorization header.
 *
 * v2 tokens (nonce + device-bound signature) are single-use. v1 tokens (signature over the
 * timestamp only) are still accepted from devices that have never sent v2, so app versions
 * from before v2 keep working until they update; after a device's first v2 token its v1
 * tokens are refused.
 */
export async function verifyAuthHeader(authHeader: string | null, now = Date.now()): Promise<AuthResult> {
  if (!authHeader) return { ok: false, reason: 'missing', deviceId: null }

  const token = parseAuthToken(authHeader)
  if (!token) return { ok: false, reason: 'malformed', deviceId: null }
  const { deviceId } = token

  if (Math.abs(now - token.timestamp) > AUTH_MAX_SKEW_MS) return { ok: false, reason: 'expired', deviceId }

  const device = getDevice(deviceId)
  if (!device) return { ok: false, reason: 'unknown_device', deviceId }

  const isV2 = token.v === 2
  if (!isV2 && device.authVersion >= 2) return { ok: false, reason: 'legacy_token_rejected', deviceId }

  let valid = false
  try {
    valid = await verify(hexToBytes(token.signature), authTokenSignedMessage(token), hexToBytes(device.publicKey))
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, reason: 'bad_signature', deviceId }

  if (isV2) {
    // Check-and-record runs synchronously after the await above, so two concurrent
    // requests carrying the same nonce can't both pass.
    pruneNonces(now)
    const key = `${deviceId}:${token.nonce}`
    if (seenNonces.has(key)) return { ok: false, reason: 'replayed', deviceId }
    seenNonces.set(key, token.timestamp + AUTH_MAX_SKEW_MS + 1_000)
    if (device.authVersion < 2) setDeviceAuthVersion(deviceId, 2)
  }

  updateDeviceLastSeen(deviceId)
  return { ok: true, deviceId }
}

// Elysia 1.4 runs a .ws() route's beforeHandle twice for one upgrade, with the same Request.
// A single-use v2 token would pass the first time and look replayed the second, so WebSocket
// upgrades verify once per Request object and share the result.
const upgradeResults = new WeakMap<Request, Promise<AuthResult>>()

export function verifyRequestOnce(request: Request): Promise<AuthResult> {
  let result = upgradeResults.get(request)
  if (!result) {
    result = verifyAuthHeader(request.headers.get('authorization'))
    upgradeResults.set(request, result)
  }
  return result
}

/** For WebSocket routes' beforeHandle (see verifyRequestOnce). */
export async function authenticateWsUpgrade(request: Request): Promise<string | null> {
  if (process.env.POCKETDEV_DEV_MODE === '1') return 'dev-device'
  const result = await verifyRequestOnce(request)
  if (!result.ok) {
    console.warn(`[auth] WebSocket rejected (${result.reason}) deviceId=${result.deviceId ?? 'unknown'}`)
    return null
  }
  return result.deviceId
}

export function parseDeviceIdFromAuthHeader(authHeader: string | null): string | null {
  if (process.env.POCKETDEV_DEV_MODE === '1') return 'dev-device'
  return parseAuthToken(authHeader)?.deviceId ?? null
}

export async function authenticateRequest(authHeader: string | null): Promise<string | null> {
  if (process.env.POCKETDEV_DEV_MODE === '1') return 'dev-device'

  const result = await verifyAuthHeader(authHeader)
  if (!result.ok) {
    console.warn(`[auth] Rejected (${result.reason}) deviceId=${result.deviceId ?? 'unknown'}`)
    return null
  }
  return result.deviceId
}
