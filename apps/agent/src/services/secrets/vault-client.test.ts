import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  VaultError,
  getVaultInfo,
  getVaultPending,
  pairWithVault,
  respondToVaultRequest,
} from './vault-client.ts'
import { json, makeVaultIdentity, startFakeVault, type FakeVault } from './test-helpers.ts'

let vault: FakeVault | null = null
afterEach(() => {
  vault?.stop()
  vault = null
})

describe('vault client', () => {
  test('info, pending, respond and pair go to the right paths', async () => {
    const { info } = makeVaultIdentity()
    vault = startFakeVault((req) => {
      const path = new URL(req.url).pathname
      if (path === '/v1/info') return json(info)
      if (path === '/v1/pending') return json({ version: 3, pending: [], resolved: [] })
      if (path === '/v1/requests/sr_1/respond') return json({ status: 'approved', detail: 'exit 0' })
      if (path === '/v1/pair') return json({ approvalKeyId: 'k', mac: 'm' })
      return json({ error: 'nope' }, 404)
    })

    expect(await getVaultInfo(vault.socketPath)).toEqual(info)
    expect(await getVaultPending(2, 50_000, vault.socketPath)).toEqual({ version: 3, pending: [], resolved: [] })
    expect(vault.requests.at(-1)!.path).toBe('/v1/pending?since=2&wait=25000') // wait capped
    const approval = {
      v: 1 as const, requestId: 'sr_1', requestHash: 'h', decision: 'deny' as const,
      sealed: null, signedAt: 1, approvalKeyId: 'k', signature: '',
    }
    expect(await respondToVaultRequest('sr_1', approval, vault.socketPath)).toEqual({ status: 'approved', detail: 'exit 0' })
    expect(vault.requests.at(-1)!.body).toEqual(approval)
    const pairReq = { v: 1 as const, pairingId: 'p', approvalPub: '04', deviceName: 'phone', mac: 'm' }
    expect(await pairWithVault(pairReq, vault.socketPath)).toEqual({ approvalKeyId: 'k', mac: 'm' })
    expect(vault.requests.at(-1)!.method).toBe('POST')
  })

  test('vault errors carry the status and message', async () => {
    vault = startFakeVault(() => json({ error: 'already resolved' }, 409))
    const err = await getVaultInfo(vault.socketPath).catch((e) => e)
    expect(err).toBeInstanceOf(VaultError)
    expect(err.status).toBe(409)
    expect(err.message).toBe('already resolved')
    expect(err.unreachable).toBe(false)
  })

  test('missing socket means unreachable', async () => {
    const err = await getVaultInfo('/nonexistent/pd/vault.sock').catch((e) => e)
    expect(err).toBeInstanceOf(VaultError)
    expect(err.unreachable).toBe(true)
    expect(err.message).toContain('vault not installed or not running')
  })

  test('a stale socket file with nothing listening means unreachable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pd-stale-'))
    const path = join(dir, 'vault.sock')
    writeFileSync(path, '')
    try {
      const err = await getVaultInfo(path).catch((e) => e)
      expect(err).toBeInstanceOf(VaultError)
      expect(err.unreachable).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
