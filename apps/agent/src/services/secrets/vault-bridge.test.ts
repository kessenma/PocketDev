import { afterEach, describe, expect, test } from 'bun:test'
import type { SecretRequestRecord, SecretRequestStatus, VaultPendingResponse } from '@pocketdev/shared/types'
import type { SecretRequestRow } from '../../db/index.ts'
import { VaultBridge, applyVaultState, checkSignedRequest, expireStaleRequests, type BridgeDeps } from './vault-bridge.ts'
import { json, makeVaultIdentity, startFakeVault, type FakeVault } from './test-helpers.ts'

const NOW = 1_800_000_000_000

function memoryDeps(now = NOW) {
  const rows = new Map<string, SecretRequestRow>()
  const events: string[] = []
  const pushed: string[] = []
  const logs: string[] = []
  const deps: BridgeDeps = {
    now: () => now,
    getPendingRows: () => [...rows.values()].filter((r) => r.status === 'pending'),
    getRowsByIds: (ids) => ids.map((id) => rows.get(id)).filter((r): r is SecretRequestRow => !!r),
    insertRow: (row) => { if (!rows.has(row.id)) rows.set(row.id, { ...row }) },
    resolveRow: (id: string, status: SecretRequestStatus, detail: string | null, at: number) => {
      const r = rows.get(id)
      if (!r || r.status !== 'pending') return false
      Object.assign(r, { status, detail, resolvedAt: at })
      return true
    },
    setPushed: (id, at) => { const r = rows.get(id); if (r) r.pushedAt = at },
    broadcastRequested: (req: SecretRequestRecord) => events.push(`requested:${req.descriptor.id}`),
    broadcastResolved: (id, status) => events.push(`resolved:${id}:${status}`),
    pushNewRequest: async (req) => { pushed.push(req.descriptor.id) },
    log: (m) => logs.push(m),
  }
  return { deps, rows, events, pushed, logs }
}

const state = (pending: VaultPendingResponse['pending'], resolved: VaultPendingResponse['resolved'] = [], version = 1): VaultPendingResponse =>
  ({ version, pending, resolved })

describe('checkSignedRequest', () => {
  test('accepts a genuine request and names what is wrong with forged ones', async () => {
    const vault = makeVaultIdentity()
    const other = makeVaultIdentity()
    const req = await vault.signedRequest()
    expect(await checkSignedRequest(req, vault.info)).toBeNull()

    // Signed by another vault key but claiming ours
    const forged = await other.signedRequest({ vaultKeyId: vault.info.vaultKeyId })
    expect(await checkSignedRequest(forged, vault.info)).toBe('bad vault signature')
    // Descriptor changed after signing
    expect(await checkSignedRequest({ ...req, descriptor: { ...req.descriptor, argv: ['rm', '-rf', '/'] } }, vault.info)).toBe('hash mismatch')
    // Hash recomputed by the attacker, signature no longer matches
    const { secretRequestHash } = await import('@pocketdev/shared/crypto')
    const tampered = { ...req.descriptor, reason: 'trust me' }
    expect(await checkSignedRequest({ ...req, descriptor: tampered, hash: secretRequestHash(tampered) }, vault.info)).toBe('bad vault signature')
    // Signed for a different vault id
    expect(await checkSignedRequest(await other.signedRequest(), vault.info)).toBe('signed for another vault key')
    expect(await checkSignedRequest({ ...req, descriptor: { ...req.descriptor, id: 'nope' } }, vault.info)).toBe('malformed descriptor')
  })
})

describe('applyVaultState', () => {
  test('stores, broadcasts and pushes new genuine requests once; drops forged ones', async () => {
    const vault = makeVaultIdentity()
    const m = memoryDeps()
    const good = await vault.signedRequest({}, NOW)
    const bad = { ...(await vault.signedRequest({}, NOW)), vaultSignature: '00'.repeat(64) }

    const r1 = await applyVaultState(state([good, bad]), vault.info, m.deps)
    expect(r1.added).toEqual([good.descriptor.id])
    expect(r1.dropped).toEqual([bad.descriptor.id])
    expect(m.rows.get(good.descriptor.id)?.pushedAt).toBe(NOW)
    expect(m.rows.has(bad.descriptor.id)).toBe(false)
    expect(m.pushed).toEqual([good.descriptor.id])
    expect(m.logs.some((l) => l.includes('bad vault signature'))).toBe(true)

    // Same snapshot again: nothing new
    const r2 = await applyVaultState(state([good], [], 2), vault.info, m.deps)
    expect(r2.added).toEqual([])
    expect(m.pushed).toHaveLength(1)
    expect(m.events).toEqual([`requested:${good.descriptor.id}`])
  })

  test('applies resolutions from the vault once', async () => {
    const vault = makeVaultIdentity()
    const m = memoryDeps()
    const req = await vault.signedRequest({}, NOW)
    await applyVaultState(state([req]), vault.info, m.deps)

    const resolved = [{ id: req.descriptor.id, status: 'approved' as const, detail: 'exit 0' }]
    expect((await applyVaultState(state([], resolved, 2), vault.info, m.deps)).resolved).toEqual([req.descriptor.id])
    expect(m.rows.get(req.descriptor.id)).toMatchObject({ status: 'approved', detail: 'exit 0', resolvedAt: NOW })
    expect((await applyVaultState(state([], resolved, 3), vault.info, m.deps)).resolved).toEqual([])
    expect(m.events.filter((e) => e.startsWith('resolved:'))).toEqual([`resolved:${req.descriptor.id}:approved`])
  })

  test('requests that vanish from the vault become cancelled, or expired if past expiry', async () => {
    const vault = makeVaultIdentity()
    const m = memoryDeps()
    const live = await vault.signedRequest({}, NOW)
    const old = await vault.signedRequest({ createdAt: NOW - 600_000, expiresAt: NOW - 1 }, NOW)
    await applyVaultState(state([live, old]), vault.info, m.deps)

    await applyVaultState(state([], [], 2), vault.info, m.deps)
    expect(m.rows.get(live.descriptor.id)?.status).toBe('cancelled')
    expect(m.rows.get(old.descriptor.id)?.status).toBe('expired')
  })

  test('a failed push does not stop the request being stored', async () => {
    const vault = makeVaultIdentity()
    const m = memoryDeps()
    m.deps.pushNewRequest = async () => { throw new Error('relay down') }
    const req = await vault.signedRequest({}, NOW)
    const r = await applyVaultState(state([req]), vault.info, m.deps)
    expect(r.added).toEqual([req.descriptor.id])
    expect(m.rows.get(req.descriptor.id)?.pushedAt).toBeNull()
    expect(m.logs.some((l) => l.includes('relay down'))).toBe(true)
  })
})

describe('expireStaleRequests', () => {
  test('expires only requests past expiry plus grace', async () => {
    const vault = makeVaultIdentity()
    const m = memoryDeps()
    const stale = await vault.signedRequest({ createdAt: NOW - 900_000, expiresAt: NOW - 120_000 }, NOW)
    const recent = await vault.signedRequest({ createdAt: NOW - 400_000, expiresAt: NOW - 10_000 }, NOW)
    await applyVaultState(state([stale, recent]), vault.info, m.deps)
    expect(expireStaleRequests(m.deps)).toEqual([stale.descriptor.id])
    expect(m.rows.get(recent.descriptor.id)?.status).toBe('pending')
  })
})

describe('VaultBridge loop', () => {
  let fake: FakeVault | null = null
  afterEach(() => {
    fake?.stop()
    fake = null
  })

  test('picks up a pending request from a real socket', async () => {
    const vault = makeVaultIdentity()
    const req = await vault.signedRequest()
    let version = 0
    fake = startFakeVault(async (r) => {
      const url = new URL(r.url)
      if (url.pathname === '/v1/info') return json(vault.info)
      if (url.pathname === '/v1/pending') {
        const since = Number(url.searchParams.get('since'))
        if (since >= 1) {
          await Bun.sleep(50) // hold like a long poll
          return json(state([req], [], 1))
        }
        version = 1
        return json(state([req], [], version))
      }
      return json({ error: 'not found' }, 404)
    })

    const m = memoryDeps(Date.now())
    const bridge = new VaultBridge(m.deps, fake.socketPath)
    bridge.start()
    try {
      for (let i = 0; i < 50 && m.pushed.length === 0; i++) await Bun.sleep(20)
    } finally {
      bridge.stop()
    }
    expect(m.pushed).toEqual([req.descriptor.id])
    expect(m.events).toContain(`requested:${req.descriptor.id}`)
    expect(m.logs.some((l) => l.includes('connected to vault'))).toBe(true)
    await Bun.sleep(100) // let the in-flight poll finish before the socket goes away
  })
})
