import { hexToBytes, secretRequestHash, vaultKeyId, vaultRequestSigningMessage, verify } from '@pocketdev/shared/crypto'
import type {
  SecretRequestRecord,
  SecretRequestStatus,
  SignedSecretRequest,
  VaultInfo,
  VaultPendingResponse,
} from '@pocketdev/shared/types'
import type { SecretRequestRow } from '../../db/index.ts'
import { rowToRecord, signedToRow } from './records.ts'
import { getVaultInfo, getVaultPending, vaultSocketExists, vaultSocketPath } from './vault-client.ts'

/**
 * Relays secret requests from the vault to the phone.
 *
 * Long-polls the vault socket, stores new requests, broadcasts them over the
 * WebSocket and pushes a notification that carries only the request id.
 * The agent is not trusted with secrets: it checks the vault's signature so it
 * doesn't show forged requests, but the phone checks it again regardless.
 */

export interface BridgeDeps {
  now(): number
  getPendingRows(): SecretRequestRow[]
  getRowsByIds(ids: string[]): SecretRequestRow[]
  insertRow(row: SecretRequestRow): void
  /** Returns true if the row was pending and is now resolved. */
  resolveRow(id: string, status: SecretRequestStatus, detail: string | null, resolvedAt: number): boolean
  setPushed(id: string, pushedAt: number): void
  broadcastRequested(request: SecretRequestRecord): void
  broadcastResolved(id: string, status: SecretRequestStatus, detail: string | null): void
  pushNewRequest(request: SecretRequestRecord): Promise<void>
  log(message: string): void
}

const ID_RE = /^sr_[0-9a-f]{32}$/

/** Returns null when the request is genuine, or the reason it isn't. */
export async function checkSignedRequest(req: SignedSecretRequest, info: VaultInfo): Promise<string | null> {
  const d = req?.descriptor
  if (!d || d.v !== 1 || typeof d.id !== 'string' || !ID_RE.test(d.id)) return 'malformed descriptor'
  if (typeof d.createdAt !== 'number' || typeof d.expiresAt !== 'number') return 'malformed descriptor'
  if (d.vaultKeyId !== vaultKeyId(info.vaultSignPub)) return 'signed for another vault key'
  let hash: string
  try {
    hash = secretRequestHash(d)
  } catch {
    return 'malformed descriptor'
  }
  if (hash !== req.hash) return 'hash mismatch'
  try {
    const ok = await verify(hexToBytes(req.vaultSignature), vaultRequestSigningMessage(hash), hexToBytes(info.vaultSignPub))
    return ok ? null : 'bad vault signature'
  } catch {
    return 'bad vault signature'
  }
}

export interface ApplyResult {
  added: string[]
  resolved: string[]
  dropped: string[]
}

/** Bring the agent's records in line with one vault state snapshot. */
export async function applyVaultState(
  state: VaultPendingResponse,
  info: VaultInfo,
  deps: BridgeDeps,
): Promise<ApplyResult> {
  const result: ApplyResult = { added: [], resolved: [], dropped: [] }
  const now = deps.now()

  const vaultPendingIds = new Set<string>()
  const known = new Map(deps.getRowsByIds(state.pending.map((p) => p?.descriptor?.id).filter(Boolean)).map((r) => [r.id, r]))

  for (const req of state.pending) {
    const reason = await checkSignedRequest(req, info)
    if (reason) {
      deps.log(`[secrets] dropped request ${req?.descriptor?.id ?? '?'} from vault: ${reason}`)
      result.dropped.push(req?.descriptor?.id ?? '?')
      continue
    }
    const id = req.descriptor.id
    vaultPendingIds.add(id)
    if (known.has(id)) continue

    const row = signedToRow(req)
    deps.insertRow(row)
    const record = rowToRecord(row)
    result.added.push(id)
    deps.broadcastRequested(record)
    try {
      await deps.pushNewRequest(record)
      deps.setPushed(id, deps.now())
    } catch (err) {
      deps.log(`[secrets] push for ${id} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const resolvedIds = new Set<string>()
  for (const r of state.resolved) {
    resolvedIds.add(r.id)
    if (deps.resolveRow(r.id, r.status, r.detail ?? null, now)) {
      result.resolved.push(r.id)
      deps.broadcastResolved(r.id, r.status, r.detail ?? null)
    }
  }

  // Pending here but gone from the vault without a recorded outcome: the vault
  // restarted or the requester went away.
  for (const row of deps.getPendingRows()) {
    if (vaultPendingIds.has(row.id) || resolvedIds.has(row.id)) continue
    const status: SecretRequestStatus = row.expiresAt <= now ? 'expired' : 'cancelled'
    if (deps.resolveRow(row.id, status, null, now)) {
      result.resolved.push(row.id)
      deps.broadcastResolved(row.id, status, null)
    }
  }

  return result
}

/** Mark pending requests well past their expiry as expired (used while the vault is unreachable). */
export function expireStaleRequests(deps: BridgeDeps, graceMs = 60_000): string[] {
  const now = deps.now()
  const expired: string[] = []
  for (const row of deps.getPendingRows()) {
    if (row.expiresAt + graceMs <= now && deps.resolveRow(row.id, 'expired', null, now)) {
      expired.push(row.id)
      deps.broadcastResolved(row.id, 'expired', null)
    }
  }
  return expired
}

// ── Loop ──────────────────────────────────────────────────────────────────────

const CHECK_INTERVAL_MS = 30_000
const BACKOFF_MIN_MS = 5_000
const BACKOFF_MAX_MS = 60_000

export class VaultBridge {
  private running = false
  private stopped = false
  private timer: ReturnType<typeof setInterval> | null = null
  private lastError: string | null = null

  constructor(
    private readonly deps: BridgeDeps,
    private readonly socketPath = vaultSocketPath(),
  ) {}

  start() {
    this.stopped = false
    this.tick()
    this.timer = setInterval(() => this.tick(), CHECK_INTERVAL_MS)
  }

  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private tick() {
    if (this.running || this.stopped) return
    if (!vaultSocketExists(this.socketPath)) {
      expireStaleRequests(this.deps)
      return
    }
    this.running = true
    void this.run().finally(() => {
      this.running = false
    })
  }

  private async run() {
    let backoff = BACKOFF_MIN_MS
    while (!this.stopped) {
      if (!vaultSocketExists(this.socketPath)) {
        this.noteError('vault socket is gone')
        return // tick() picks it up again when the socket returns
      }
      try {
        const info = await getVaultInfo(this.socketPath)
        this.noteConnected(info)
        let since = 0
        while (!this.stopped) {
          const state = await getVaultPending(since, undefined, this.socketPath)
          await applyVaultState(state, info, this.deps)
          since = state.version
          backoff = BACKOFF_MIN_MS
        }
      } catch (err) {
        this.noteError(err instanceof Error ? err.message : String(err))
        expireStaleRequests(this.deps)
        await Bun.sleep(backoff)
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
      }
    }
  }

  private noteConnected(info: VaultInfo) {
    if (this.lastError !== null || !this.announced) {
      this.deps.log(`[secrets] connected to vault ${info.vaultKeyId} on ${info.host} (${info.pairedKeys.length} paired key(s))`)
    }
    this.announced = true
    this.lastError = null
  }

  private announced = false

  private noteError(message: string) {
    if (message !== this.lastError) this.deps.log(`[secrets] vault bridge: ${message}`)
    this.lastError = message
  }
}

let bridge: VaultBridge | null = null

/** Wire the bridge to the real DB, WebSocket and push relay. Called once from index.ts. */
export async function startVaultBridge(): Promise<VaultBridge> {
  if (bridge) return bridge
  const db = await import('../../db/index.ts')
  const ws = await import('../terminal/ws.ts')
  const push = await import('../push/relay-push.ts')

  const deps: BridgeDeps = {
    now: () => Date.now(),
    getPendingRows: db.getPendingSecretRequestRows,
    getRowsByIds: db.getSecretRequestRowsByIds,
    insertRow: db.insertSecretRequestRow,
    resolveRow: db.resolveSecretRequestRow,
    setPushed: db.setSecretRequestPushed,
    broadcastRequested: (request) => ws.broadcast(ws.makeMessage('secret.requested', { request })),
    broadcastResolved: (id, status, detail) => ws.broadcast(ws.makeMessage('secret.resolved', { id, status, detail })),
    pushNewRequest: async (request) => {
      // The relay and Apple can read push payloads: send only the request id.
      const sends = db.getDevices()
        .filter((d) => d.apnsToken)
        .map((d) => push.sendPush({
          apnsToken: d.apnsToken!,
          title: 'Approval needed',
          message: `A program on ${request.descriptor.host} is asking for a secret.`,
          data: { type: 'secret_request', requestId: request.descriptor.id },
          deviceId: d.id,
        }))
      await Promise.all(sends)
    },
    log: (message) => console.log(message),
  }

  bridge = new VaultBridge(deps)
  bridge.start()
  return bridge
}
