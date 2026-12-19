import { existsSync } from 'node:fs'
import type {
  SecretApproval,
  SecretRequestStatus,
  VaultInfo,
  VaultPairRequest,
  VaultPairResult,
  VaultPendingResponse,
} from '@pocketdev/shared/types'

/**
 * Client for the PocketDev vault's local socket (HTTP over a unix socket).
 * The vault runs as its own OS user; see docs/secrets/STATUS.md.
 */

export const DEFAULT_VAULT_SOCKET =
  process.platform === 'darwin'
    ? '/var/db/pocketdev-vault/run/vault.sock'
    : '/var/lib/pocketdev-vault/run/vault.sock'

export function vaultSocketPath(): string {
  return process.env.POCKETDEV_VAULT_SOCKET || DEFAULT_VAULT_SOCKET
}

export function vaultSocketExists(socketPath = vaultSocketPath()): boolean {
  return existsSync(socketPath)
}

export const VAULT_UNREACHABLE = 'vault not installed or not running'

/** An error from the vault. `status` is the vault's HTTP status, or 0 when it couldn't be reached. */
export class VaultError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'VaultError'
  }

  get unreachable(): boolean {
    return this.status === 0
  }
}

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_WAIT_MS = 25_000

interface CallOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  timeoutMs?: number
  socketPath?: string
}

async function call<T>(path: string, opts: CallOptions = {}): Promise<T> {
  const socketPath = opts.socketPath ?? vaultSocketPath()
  if (!existsSync(socketPath)) throw new VaultError(VAULT_UNREACHABLE, 0)

  let res: Response
  try {
    res = await fetch(`http://vault${path}`, {
      unix: socketPath,
      method: opts.method ?? 'GET',
      headers: opts.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    } as RequestInit)
  } catch (err) {
    const code = (err as { code?: string })?.code
    const name = (err as { name?: string })?.name
    if (name === 'TimeoutError' || name === 'AbortError') throw new VaultError('vault did not answer in time', 0)
    if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'FailedToOpenSocket' || code === 'ConnectionRefused') {
      throw new VaultError(VAULT_UNREACHABLE, 0)
    }
    throw new VaultError(`${VAULT_UNREACHABLE}: ${err instanceof Error ? err.message : String(err)}`, 0)
  }

  let payload: unknown = null
  const text = await res.text()
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      if (res.ok) throw new VaultError('vault sent a response that is not JSON', 502)
    }
  }
  if (!res.ok) {
    const message = (payload as { error?: unknown })?.error
    throw new VaultError(typeof message === 'string' ? message : `vault returned ${res.status}`, res.status)
  }
  return payload as T
}

export function getVaultInfo(socketPath?: string): Promise<VaultInfo> {
  return call<VaultInfo>('/v1/info', { socketPath })
}

/** Long poll: returns at once if the vault's version is past `since`, else after up to `waitMs`. */
export function getVaultPending(since: number, waitMs = MAX_WAIT_MS, socketPath?: string): Promise<VaultPendingResponse> {
  const wait = Math.max(0, Math.min(waitMs, MAX_WAIT_MS))
  return call<VaultPendingResponse>(`/v1/pending?since=${since}&wait=${wait}`, {
    socketPath,
    timeoutMs: wait + 5_000,
  })
}

export function respondToVaultRequest(
  id: string,
  approval: SecretApproval,
  socketPath?: string,
): Promise<{ status: SecretRequestStatus; detail: string | null }> {
  return call(`/v1/requests/${encodeURIComponent(id)}/respond`, { method: 'POST', body: approval, socketPath })
}

export function pairWithVault(request: VaultPairRequest, socketPath?: string): Promise<VaultPairResult> {
  return call<VaultPairResult>('/v1/pair', { method: 'POST', body: request, socketPath })
}
