import { authTokenMessageV2, encodeAuthHeader, randomNonceHex } from '@pocketdev/shared/crypto'
import { signBytes } from './crypto'
import { getServer, getServerAuthVersion, setServerAuthVersion, type StoredServer } from './storage'

export interface PairResponse {
  deviceId: string
  serverPublicKey?: string
}

interface PairResponseWire {
  deviceId?: string
  device_id?: string
  serverId?: string
  server_id?: string
  serverPublicKey?: string
  server_public_key?: string
}

export function normalizePairResponse(data: unknown): PairResponse {
  const payload = data as PairResponseWire
  const deviceId = payload.deviceId ?? payload.device_id ?? payload.serverId ?? payload.server_id

  if (!deviceId) {
    throw new Error('Pairing response missing device ID')
  }

  return {
    deviceId,
    serverPublicKey: payload.serverPublicKey ?? payload.server_public_key,
  }
}

// ─── Which header version does the paired agent accept? ───
// Agents list `auth_versions` in GET /PocketDev/health; ones from before v2 don't, and
// can only check v1. Asked once per app session per server (only a successful answer is
// remembered); if the agent can't be asked, the last answer seen for it is used.
const HEALTH_TIMEOUT_MS = 5_000
let learned: { key: string; version: 1 | 2 } | null = null

function serverKey(server: StoredServer) {
  return `${server.secure ? 'https' : 'http'}://${server.ip}:${server.port}#${server.deviceId}`
}

let asking: { key: string; promise: Promise<1 | 2> } | null = null

function agentAuthVersion(server: StoredServer): Promise<1 | 2> {
  const key = serverKey(server)
  if (learned?.key === key) return Promise.resolve(learned.version)
  // The app fires many requests at once on launch: let them share one question.
  if (asking?.key !== key) {
    const promise = askAgent(server, key).finally(() => {
      if (asking?.promise === promise) asking = null
    })
    asking = { key, promise }
  }
  return asking.promise
}

async function askAgent(server: StoredServer, key: string): Promise<1 | 2> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
  try {
    const protocol = server.secure ? 'https' : 'http'
    const res = await fetch(`${protocol}://${server.ip}:${server.port}/PocketDev/health`, { signal: controller.signal })
    if (!res.ok) throw new Error(`health ${res.status}`)
    const body = (await res.json()) as { auth_versions?: unknown }
    const version: 1 | 2 = Array.isArray(body.auth_versions) && body.auth_versions.includes(2) ? 2 : 1
    learned = { key, version }
    setServerAuthVersion(version)
    return version
  } catch {
    return getServerAuthVersion() ?? 1
  } finally {
    clearTimeout(timer)
  }
}

/** Test hook. */
export function _forgetAgentAuthVersion() {
  learned = null
  asking = null
}

/**
 * Sign an auth header for the paired agent. Build a new one for every request.
 *
 * v2 (agents that support it): signed over the device id, timestamp and a random nonce;
 * the agent accepts each nonce once, so a captured header can't be replayed, and after
 * the first v2 header it refuses v1 from this device.
 * v1 (older agents): signed over the timestamp only.
 */
export async function buildPocketDevAuthorizationHeader(timestamp = Date.now()): Promise<string> {
  // Read synchronously, before any await: unpair clears the server right after starting
  // its (signed) unpair request.
  const server = getServer()
  if (!server) {
    console.warn('[auth] No paired device found in storage')
    throw new Error('No paired device found')
  }
  const { deviceId } = server

  if ((await agentAuthVersion(server)) === 2) {
    const nonce = randomNonceHex()
    const signature = await signBytes(authTokenMessageV2(deviceId, timestamp, nonce))
    return encodeAuthHeader({ v: 2, deviceId, timestamp, nonce, signature })
  }

  const signature = await signBytes(new TextEncoder().encode(String(timestamp)))
  return encodeAuthHeader({ deviceId, timestamp, signature })
}
