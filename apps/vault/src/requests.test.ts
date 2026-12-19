import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { secretRequestHash, sealSecret, vaultRequestSigningMessage, verify, hexToBytes } from '@pocketdev/shared/crypto'
import type { VaultRunRequest } from '@pocketdev/shared/types'
import type { VaultConfig } from './config.ts'
import { VaultError } from './errors.ts'
import { Pairing } from './pairing.ts'
import { RequestManager } from './requests.ts'
import { AuditLog, ensureDataDir, loadOrCreateKeys, PairedKeyStore, type VaultKeys } from './store.ts'
import { fakePhone, tempConfig } from './test-helpers.ts'

let cfg: VaultConfig
let cleanup: () => void
let keys: VaultKeys
let paired: PairedKeyStore
let manager: RequestManager
let pairing: Pairing
let script: string

beforeEach(() => {
  ;({ cfg, cleanup } = tempConfig())
  ensureDataDir(cfg.dataDir)
  keys = loadOrCreateKeys(cfg.dataDir)
  paired = new PairedKeyStore(cfg.dataDir)
  manager = new RequestManager(cfg, keys, paired, new AuditLog(cfg.dataDir))
  pairing = new Pairing(keys, paired, cfg.host, cfg.pairingTtlMs)
  script = join(cfg.root, 'tool.sh')
  writeFileSync(script, '#!/bin/sh\nread s\necho ok\n')
  chmodSync(script, 0o755)
})
afterEach(() => cleanup())

function runRequest(overrides: Partial<VaultRunRequest> = {}): VaultRunRequest {
  return { kind: 'run', name: 'api-key', argv: [script, 'a'], cwd: cfg.root, reason: 'test', user: 'dev', ...overrides }
}

function pairedPhone() {
  const phone = fakePhone()
  pairing.complete(phone.pairRequest(pairing.createOffer()))
  return phone
}

async function expectVaultError(fn: () => unknown, status: number) {
  try {
    await fn()
  } catch (err) {
    expect(err).toBeInstanceOf(VaultError)
    expect((err as VaultError).status).toBe(status)
    return
  }
  throw new Error(`expected VaultError ${status}`)
}

describe('create', () => {
  test('builds a signed descriptor with the resolved executable', async () => {
    const { signed } = await manager.create(runRequest())
    const d = signed.descriptor
    expect(d.id).toMatch(/^sr_[0-9a-f]{32}$/)
    expect(d.executable).toEndWith('/tool.sh')
    expect(d.executableSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(d.vaultKeyId).toBe(keys.keyId)
    expect(d.requester).toEqual({ user: 'dev', label: null })
    expect(signed.hash).toBe(secretRequestHash(d))
    expect(await verify(hexToBytes(signed.vaultSignature), vaultRequestSigningMessage(signed.hash), hexToBytes(keys.signPub))).toBe(true)
    expect(manager.snapshot().pending.map((p) => p.descriptor.id)).toEqual([d.id])
  })

  test('validates input', async () => {
    await expectVaultError(() => manager.create(runRequest({ kind: 'nope' as never })), 400)
    await expectVaultError(() => manager.create(runRequest({ name: 'bad name!' })), 400)
    await expectVaultError(() => manager.create(runRequest({ argv: [] })), 400)
    await expectVaultError(() => manager.create(runRequest({ argv: ['relative/tool.sh'] })), 400)
    await expectVaultError(() => manager.create(runRequest({ argv: ['/does/not/exist'] })), 400)
    await expectVaultError(() => manager.create(runRequest({ cwd: 'relative' })), 400)
    await expectVaultError(() => manager.create(runRequest({ cwd: '/does/not/exist' })), 400)
    await expectVaultError(() => manager.create(runRequest({ argv: [cfg.root] })), 400)
    await expectVaultError(() => manager.create(runRequest({ kind: 'reveal', argv: [script] })), 400)
  })

  test('sudo is always named sudo; reveal has no executable', async () => {
    const sudo = await manager.create(runRequest({ kind: 'sudo', name: 'whatever' }))
    expect(sudo.signed.descriptor.name).toBe('sudo')
    expect(sudo.signed.descriptor.runAs).toContain('root')
    const reveal = await manager.create(runRequest({ kind: 'reveal', name: 'otp', argv: [] }))
    expect(reveal.signed.descriptor.executable).toBeNull()
  })

  test('strips control characters from free text', async () => {
    const { signed } = await manager.create(runRequest({ reason: 'fix\u001b[31m dns\u0007', label: 'hermes\u0000' }))
    expect(signed.descriptor.reason).toBe('fix[31m dns')
    expect(signed.descriptor.requester.label).toBe('hermes')
  })
})

describe('respond', () => {
  test('a valid approval releases the secret exactly once', async () => {
    const phone = pairedPhone()
    const { signed, outcome } = await manager.create(runRequest())
    expect(manager.respond(signed.descriptor.id, phone.approve(signed, 'hunter2', keys.boxPub))).toEqual({ status: 'approved', detail: null })
    expect(await outcome).toEqual({ status: 'approved', secret: 'hunter2', approvalKeyId: phone.keyId })
    await expectVaultError(() => manager.respond(signed.descriptor.id, phone.approve(signed, 'again', keys.boxPub)), 409)
    expect(manager.snapshot().resolved).toEqual([{ id: signed.descriptor.id, status: 'approved', detail: null }])
  })

  test('rejects approvals from unpaired phones and bad signatures', async () => {
    pairedPhone()
    const stranger = fakePhone()
    const { signed } = await manager.create(runRequest())
    await expectVaultError(() => manager.respond(signed.descriptor.id, stranger.approve(signed, 'x', keys.boxPub)), 403)
    const phone = pairedPhone()
    const good = phone.approve(signed, 'x', keys.boxPub)
    await expectVaultError(() => manager.respond(signed.descriptor.id, { ...good, signature: stranger.approve(signed, 'x', keys.boxPub).signature }), 403)
    // Swapping the sealed secret breaks the signature, so a relay can't substitute its own value.
    await expectVaultError(() => manager.respond(signed.descriptor.id, { ...good, sealed: sealSecret('evil', keys.boxPub, signed.hash) }), 403)
    expect(manager.pendingCount()).toBe(1)
  })

  test('rejects approvals for a different descriptor', async () => {
    const phone = pairedPhone()
    const a = await manager.create(runRequest())
    const b = await manager.create(runRequest({ argv: [script, 'rm', '-rf'] }))
    const forB = phone.approve(b.signed, 'x', keys.boxPub)
    await expectVaultError(() => manager.respond(a.signed.descriptor.id, forB), 400)
    await expectVaultError(() => manager.respond(a.signed.descriptor.id, { ...forB, requestId: a.signed.descriptor.id }), 400)
  })

  test('rejects a secret sealed to another vault', async () => {
    const phone = pairedPhone()
    const { signed } = await manager.create(runRequest())
    const otherVault = (await import('@pocketdev/shared/crypto')).generateBoxKeypair()
    await expectVaultError(() => manager.respond(signed.descriptor.id, phone.approve(signed, 'x', otherVault.publicKey)), 400)
  })

  test('rejects stale signatures', async () => {
    const phone = pairedPhone()
    const { signed } = await manager.create(runRequest())
    const old = phone.approve(signed, 'x', keys.boxPub, signed.descriptor.createdAt - 10 * 60_000)
    await expectVaultError(() => manager.respond(signed.descriptor.id, old), 403)
  })

  test('denials work signed or unsigned', async () => {
    const phone = pairedPhone()
    const a = await manager.create(runRequest())
    expect(manager.respond(a.signed.descriptor.id, phone.deny(a.signed, false)).status).toBe('denied')
    expect(await a.outcome).toEqual({ status: 'denied' })
    const b = await manager.create(runRequest())
    expect(manager.respond(b.signed.descriptor.id, phone.deny(b.signed)).status).toBe('denied')
  })

  test('expired requests refuse answers', async () => {
    const phone = pairedPhone()
    const { signed, outcome } = await manager.create(runRequest())
    await expectVaultError(() => manager.respond(signed.descriptor.id, phone.approve(signed, 'x', keys.boxPub), signed.descriptor.expiresAt + 1), 410)
    expect(await outcome).toEqual({ status: 'expired' })
  })

  test('unknown ids are 404', async () => {
    const phone = pairedPhone()
    const { signed } = await manager.create(runRequest())
    await expectVaultError(() => manager.respond('sr_' + '0'.repeat(32), phone.approve(signed, 'x', keys.boxPub)), 404)
  })
})

describe('waitForChange', () => {
  test('returns immediately when behind, otherwise when something changes', async () => {
    const start = manager.snapshot().version
    const waiting = manager.waitForChange(start, 5_000)
    const { signed } = await manager.create(runRequest())
    const snap = await waiting
    expect(snap.version).toBeGreaterThan(start)
    expect(snap.pending[0]!.descriptor.id).toBe(signed.descriptor.id)
    const t0 = Date.now()
    await manager.waitForChange(snap.version, 50)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40)
  })

  test('cancel resolves the outcome and records it', async () => {
    const { signed, outcome } = await manager.create(runRequest())
    manager.cancel(signed.descriptor.id)
    expect(await outcome).toEqual({ status: 'cancelled' })
    expect(manager.snapshot().resolved[0]!.status).toBe('cancelled')
  })
})

describe('pairing', () => {
  test('pairs once with a valid proof, and returns a proof for the phone', async () => {
    const phone = fakePhone()
    const offer = pairing.createOffer()
    const result = pairing.complete(phone.pairRequest(offer))
    expect(result.approvalKeyId).toBe(phone.keyId)
    expect(paired.get(phone.keyId)?.publicKey).toBe(phone.publicKey)
    await expectVaultError(() => pairing.complete(phone.pairRequest(offer)), 410)
  })

  test('rejects a wrong proof and burns the code after five tries', async () => {
    const phone = fakePhone()
    const offer = pairing.createOffer()
    const bad = { ...phone.pairRequest(offer), mac: '00'.repeat(32) }
    for (let i = 0; i < 5; i++) await expectVaultError(() => pairing.complete(bad), 403)
    await expectVaultError(() => pairing.complete(phone.pairRequest(offer)), 410)
  })

  test('rejects expired codes and invalid keys', async () => {
    const phone = fakePhone()
    const offer = pairing.createOffer(Date.now() - cfg.pairingTtlMs - 1)
    await expectVaultError(() => pairing.complete(phone.pairRequest(offer)), 410)
    const fresh = pairing.createOffer()
    await expectVaultError(() => pairing.complete({ ...phone.pairRequest(fresh), approvalPub: '04' + '11'.repeat(64) }), 400)
  })
})
