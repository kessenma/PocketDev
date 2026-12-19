import { isAbsolute } from 'node:path'
import {
  newSecretRequestId,
  openSealedSecret,
  secretRequestHash,
  vaultRequestSigningMessage,
  verifySecretApproval,
} from '@pocketdev/shared/crypto'
import type {
  SecretApproval,
  SecretRequestDescriptor,
  SecretRequestKind,
  SecretRequestStatus,
  SecretResolvedEvent,
  SignedSecretRequest,
  VaultPendingResponse,
  VaultRunRequest,
} from '@pocketdev/shared/types'
import type { VaultConfig } from './config.ts'
import { VaultError } from './errors.ts'
import { inspectExecutable, stageExecutable } from './exec.ts'
import { signWithVault, type AuditLog, type PairedKeyStore, type VaultKeys } from './store.ts'

export type Outcome =
  | { status: 'approved'; secret: string; approvalKeyId: string }
  | { status: 'denied' | 'expired' | 'cancelled' }

export interface Staged {
  /** The vault-owned copy of the executable, as hashed in the descriptor. */
  path: string
  cleanup: () => void
}

interface Entry {
  signed: SignedSecretRequest
  staged: Staged | null
  settle: (o: Outcome) => void
  timer: ReturnType<typeof setTimeout>
}

export interface CreatedRequest {
  signed: SignedSecretRequest
  /** Null for `reveal`. The caller removes it once an approved command has run. */
  staged: Staged | null
  outcome: Promise<Outcome>
}

const KINDS: SecretRequestKind[] = ['run', 'sudo', 'reveal']
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/
const RECENT_MS = 5 * 60_000
/** Allowed gap between the phone's signedAt and the vault's clock. */
const SIGNED_AT_SLACK_MS = 60_000

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max).trim() : ''
}

/**
 * Pending requests and the rules for answering them. In memory only: a request
 * lives as long as the `secret` command that made it stays connected.
 */
export class RequestManager {
  private entries = new Map<string, Entry>()
  private recent: (SecretResolvedEvent & { at: number })[] = []
  private version = 0
  private waiters = new Set<() => void>()

  constructor(
    private readonly cfg: VaultConfig,
    private readonly keys: VaultKeys,
    private readonly paired: PairedKeyStore,
    private readonly audit: AuditLog,
  ) {}

  async create(input: VaultRunRequest, now = Date.now()): Promise<CreatedRequest> {
    const kind = input?.kind
    if (!KINDS.includes(kind)) throw new VaultError(400, 'kind must be run, sudo or reveal')
    const name = kind === 'sudo' ? 'sudo' : cleanText(input.name, 64)
    if (!NAME_RE.test(name)) throw new VaultError(400, 'name must be 1-64 letters, digits, or . _ : @ -')
    const argv = Array.isArray(input.argv) ? input.argv : []
    if (!argv.every((a) => typeof a === 'string' && a.length <= 4096) || argv.length > 256) {
      throw new VaultError(400, 'argv must be at most 256 strings')
    }
    if (kind === 'reveal' && argv.length > 0) throw new VaultError(400, 'reveal takes no command')
    if (kind !== 'reveal' && argv.length === 0) throw new VaultError(400, 'a command is required')
    const cwd = typeof input.cwd === 'string' ? input.cwd : ''
    if (!isAbsolute(cwd) || cwd.length > 4096) throw new VaultError(400, 'cwd must be an absolute path')
    if (this.entries.size >= this.cfg.maxPending) throw new VaultError(429, 'too many pending requests')

    // Read the executable as the developer's user (this also checks cwd), so we can
    // hash it now and later run exactly these bytes.
    let inspected: Awaited<ReturnType<typeof inspectExecutable>> | null = null
    if (kind !== 'reveal') {
      try {
        inspected = await inspectExecutable(argv[0]!, cwd, this.cfg)
      } catch (err) {
        throw new VaultError(400, (err as Error).message)
      }
    }

    const requestedTimeout = typeof input.timeoutMs === 'number' ? input.timeoutMs : this.cfg.defaultTimeoutMs
    const timeout = Math.min(Math.max(requestedTimeout, 30_000), this.cfg.maxTimeoutMs)
    const user = typeof input.user === 'string' && USER_RE.test(input.user) ? input.user : 'unknown'
    const descriptor: SecretRequestDescriptor = {
      v: 1,
      id: newSecretRequestId(),
      kind,
      name,
      argv,
      executable: inspected?.path ?? null,
      executableSha256: inspected?.sha256 ?? null,
      cwd,
      reason: cleanText(input.reason, 500),
      requester: { user, label: cleanText(input.label, 100) || null },
      host: this.cfg.host,
      runAs: kind === 'sudo' ? `root (via sudo as ${this.cfg.runAs})` : this.cfg.runAs,
      createdAt: now,
      expiresAt: now + timeout,
      vaultKeyId: this.keys.keyId,
    }
    const hash = secretRequestHash(descriptor)
    const signed: SignedSecretRequest = {
      descriptor,
      hash,
      vaultSignature: await signWithVault(this.keys, vaultRequestSigningMessage(hash)),
    }

    const staged = inspected ? stageExecutable(descriptor.id, inspected, this.cfg) : null
    let settle!: (o: Outcome) => void
    const outcome = new Promise<Outcome>((r) => (settle = r))
    const timer = setTimeout(() => this.finish(descriptor.id, { status: 'expired' }), timeout)
    this.entries.set(descriptor.id, { signed, staged, settle, timer })
    this.audit.write({
      event: 'requested',
      requestId: descriptor.id,
      kind,
      name,
      argv,
      executable: descriptor.executable,
      executableSha256: descriptor.executableSha256,
      cwd,
      reason: descriptor.reason,
      requester: descriptor.requester,
    })
    this.bump()
    return { signed, staged, outcome }
  }

  /** The requester went away. */
  cancel(id: string): void {
    this.finish(id, { status: 'cancelled' })
  }

  respond(id: string, approval: SecretApproval, now = Date.now()): { status: SecretRequestStatus; detail: string | null } {
    const entry = this.entries.get(id)
    if (!entry) {
      if (this.recent.some((r) => r.id === id)) throw new VaultError(409, 'request already answered')
      throw new VaultError(404, 'unknown request')
    }
    const { descriptor, hash } = entry.signed
    if (now > descriptor.expiresAt) {
      this.finish(id, { status: 'expired' })
      throw new VaultError(410, 'request expired')
    }
    if (!approval || approval.v !== 1 || approval.requestId !== id || approval.requestHash !== hash) {
      throw new VaultError(400, 'approval does not match this request')
    }

    if (approval.decision === 'deny') {
      // Unsigned denials are fine: anyone who can deliver one could also just drop the request.
      const key = this.paired.get(approval.approvalKeyId)
      const signed = !!key && verifySecretApproval(approval, key.publicKey)
      this.finish(id, { status: 'denied' }, { signedDeny: signed })
      return { status: 'denied', detail: null }
    }
    if (approval.decision !== 'approve') throw new VaultError(400, 'decision must be approve or deny')

    const key = this.paired.get(approval.approvalKeyId)
    if (!key) throw new VaultError(403, 'this phone is not paired with the vault')
    if (!verifySecretApproval(approval, key.publicKey)) throw new VaultError(403, 'approval signature is not valid')
    if (approval.signedAt < descriptor.createdAt - SIGNED_AT_SLACK_MS || approval.signedAt > now + SIGNED_AT_SLACK_MS) {
      throw new VaultError(403, 'approval timestamp is out of range')
    }
    if (!approval.sealed) throw new VaultError(400, 'approval has no sealed secret')
    let secret: string
    try {
      secret = openSealedSecret(approval.sealed, this.keys.boxPriv, hash)
    } catch {
      throw new VaultError(400, 'could not open the sealed secret')
    }
    this.finish(id, { status: 'approved', secret, approvalKeyId: key.id })
    return { status: 'approved', detail: null }
  }

  /** Record how an approved request ended, e.g. "exit 0". */
  setDetail(id: string, detail: string): void {
    const r = this.recent.find((x) => x.id === id)
    if (!r) return
    r.detail = detail
    this.audit.write({ event: 'finished', requestId: id, detail })
    this.bump()
  }

  /** Record that an approved request couldn't be carried out. */
  markFailed(id: string, detail: string): void {
    const r = this.recent.find((x) => x.id === id)
    if (!r) return
    r.status = 'failed'
    r.detail = detail.slice(0, 200)
    this.audit.write({ event: 'failed', requestId: id, detail: r.detail })
    this.bump()
  }

  snapshot(now = Date.now()): VaultPendingResponse {
    this.recent = this.recent.filter((r) => now - r.at < RECENT_MS)
    return {
      version: this.version,
      pending: [...this.entries.values()].map((e) => e.signed),
      resolved: this.recent.map(({ id, status, detail }) => ({ id, status, detail })),
    }
  }

  /** Resolve as soon as the version passes `since`, or after `waitMs`. */
  async waitForChange(since: number, waitMs: number): Promise<VaultPendingResponse> {
    if (this.version > since || waitMs <= 0) return this.snapshot()
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t)
        this.waiters.delete(done)
        resolve()
      }
      const t = setTimeout(done, waitMs)
      this.waiters.add(done)
    })
    return this.snapshot()
  }

  pendingCount(): number {
    return this.entries.size
  }

  private finish(id: string, outcome: Outcome, extra: Record<string, unknown> = {}): void {
    const entry = this.entries.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.entries.delete(id)
    // An approved command still needs its copy; the server removes it after the run.
    if (outcome.status !== 'approved') entry.staged?.cleanup()
    this.recent.push({ id, status: outcome.status, detail: null, at: Date.now() })
    this.audit.write({
      event: outcome.status,
      requestId: id,
      ...(outcome.status === 'approved' ? { approvalKeyId: outcome.approvalKeyId } : {}),
      ...extra,
    })
    this.bump()
    entry.settle(outcome)
  }

  private bump(): void {
    this.version++
    for (const w of [...this.waiters]) w()
  }
}
