import { beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  authTokenMessageV2,
  bytesToHex,
  encodeAuthHeader,
  generateKeypair,
  randomNonceHex,
  sign,
} from '@pocketdev/shared/crypto'

type Row = { id: string; publicKey: string; authVersion: number }
const devices = new Map<string, Row>()

mock.module('../../db/index.ts', () => ({
  getDevice: (id: string) => devices.get(id),
  setDeviceAuthVersion: (id: string, v: number) => {
    const d = devices.get(id)
    if (d) d.authVersion = v
  },
  updateDeviceLastSeen: () => {},
}))

const { verifyAuthHeader, verifyRequestOnce, _resetReplayCache } = await import('./auth.ts')

const kp = generateKeypair()
const other = generateKeypair()
const NOW = 1_800_000_000_000

async function v2Header(opts: { deviceId?: string; timestamp?: number; nonce?: string; key?: Uint8Array } = {}) {
  const deviceId = opts.deviceId ?? 'phone-1'
  const timestamp = opts.timestamp ?? NOW
  const nonce = opts.nonce ?? randomNonceHex()
  const sig = await sign(authTokenMessageV2(deviceId, timestamp, nonce), opts.key ?? kp.privateKey)
  return encodeAuthHeader({ v: 2, deviceId, timestamp, nonce, signature: bytesToHex(sig) })
}

async function v1Header(timestamp = NOW, deviceId = 'phone-1') {
  const sig = await sign(new TextEncoder().encode(String(timestamp)), kp.privateKey)
  return encodeAuthHeader({ deviceId, timestamp, signature: bytesToHex(sig) })
}

beforeEach(() => {
  devices.clear()
  devices.set('phone-1', { id: 'phone-1', publicKey: bytesToHex(kp.publicKey), authVersion: 1 })
  _resetReplayCache()
})

describe('verifyAuthHeader', () => {
  test('accepts a fresh v2 token', async () => {
    expect(await verifyAuthHeader(await v2Header(), NOW)).toEqual({ ok: true, deviceId: 'phone-1' })
  })

  test('rejects the same v2 token twice', async () => {
    const h = await v2Header()
    expect((await verifyAuthHeader(h, NOW)).ok).toBe(true)
    expect(await verifyAuthHeader(h, NOW + 1_000)).toMatchObject({ ok: false, reason: 'replayed' })
  })

  test('concurrent requests in the same millisecond each pass (different nonces)', async () => {
    const [a, b] = await Promise.all([v2Header(), v2Header()])
    const results = await Promise.all([verifyAuthHeader(a, NOW), verifyAuthHeader(b, NOW)])
    expect(results.map((r) => r.ok)).toEqual([true, true])
  })

  test('two concurrent uses of one token: exactly one passes', async () => {
    const h = await v2Header()
    const results = await Promise.all([verifyAuthHeader(h, NOW), verifyAuthHeader(h, NOW)])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
  })

  test('rejects tokens outside the 30s window', async () => {
    expect(await verifyAuthHeader(await v2Header({ timestamp: NOW - 31_000 }), NOW)).toMatchObject({ reason: 'expired' })
    expect(await verifyAuthHeader(await v2Header({ timestamp: NOW + 31_000 }), NOW)).toMatchObject({ reason: 'expired' })
  })

  test('signature is bound to the device id', async () => {
    devices.set('phone-2', { id: 'phone-2', publicKey: bytesToHex(other.publicKey), authVersion: 1 })
    // Signed by phone-1's key but claiming to be phone-2.
    expect(await verifyAuthHeader(await v2Header({ deviceId: 'phone-2' }), NOW)).toMatchObject({ reason: 'bad_signature' })
  })

  test('rejects a signature from the wrong key', async () => {
    expect(await verifyAuthHeader(await v2Header({ key: other.privateKey }), NOW)).toMatchObject({ reason: 'bad_signature' })
  })

  test('rejects unknown devices and garbage', async () => {
    expect(await verifyAuthHeader(await v2Header({ deviceId: 'nope' }), NOW)).toMatchObject({ reason: 'unknown_device' })
    expect(await verifyAuthHeader('PocketDev not-base64!', NOW)).toMatchObject({ reason: 'malformed' })
    expect(await verifyAuthHeader(null, NOW)).toMatchObject({ reason: 'missing' })
  })

  test('v1 tokens still work for devices that never sent v2', async () => {
    expect(await verifyAuthHeader(await v1Header(), NOW)).toEqual({ ok: true, deviceId: 'phone-1' })
  })

  test('after the first v2 token, v1 tokens from that device are refused', async () => {
    expect((await verifyAuthHeader(await v2Header(), NOW)).ok).toBe(true)
    expect(devices.get('phone-1')!.authVersion).toBe(2)
    expect(await verifyAuthHeader(await v1Header(), NOW)).toMatchObject({ ok: false, reason: 'legacy_token_rejected' })
  })

  test('a v1 signature can not be passed off as v2 (or the reverse)', async () => {
    const sig = await sign(new TextEncoder().encode(String(NOW)), kp.privateKey)
    const forged = encodeAuthHeader({ v: 2, deviceId: 'phone-1', timestamp: NOW, nonce: randomNonceHex(), signature: bytesToHex(sig) })
    expect(await verifyAuthHeader(forged, NOW)).toMatchObject({ reason: 'bad_signature' })
  })

  test('WebSocket upgrades: one Request verified twice (Elysia runs beforeHandle twice) passes both times', async () => {
    const h = await v2Header({ timestamp: Date.now() })
    const req = new Request('http://agent/PocketDev/ws', { headers: { authorization: h } })
    expect((await verifyRequestOnce(req)).ok).toBe(true)
    expect((await verifyRequestOnce(req)).ok).toBe(true)
    // A different request carrying the same header is still a replay.
    const replay = new Request('http://agent/PocketDev/ws', { headers: { authorization: h } })
    expect(await verifyRequestOnce(replay)).toMatchObject({ ok: false, reason: 'replayed' })
  })
})
