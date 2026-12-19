import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as realDb from '../db/index.ts'
import type { SecretRequestRow } from '../db/index.ts'
import { signedToRow } from '../services/secrets/records.ts'
import { json, makeVaultIdentity, startFakeVault, type FakeVault } from '../services/secrets/test-helpers.ts'

// In-memory stand-ins for the DB and the WebSocket broadcast.
const rows = new Map<string, SecretRequestRow>()
const broadcasts: { type: string; payload: unknown }[] = []

mock.module('../db/index.ts', () => ({
  ...realDb,
  getSecretRequestRow: (id: string) => rows.get(id),
  getPendingSecretRequestRows: () => [...rows.values()].filter((r) => r.status === 'pending'),
  getRecentResolvedSecretRequestRows: (limit = 20) =>
    [...rows.values()].filter((r) => r.status !== 'pending').sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
  resolveSecretRequestRow: (id: string, status: string, detail: string | null, at: number) => {
    const r = rows.get(id)
    if (!r || r.status !== 'pending') return false
    Object.assign(r, { status, detail, resolvedAt: at })
    return true
  },
}))
mock.module('../services/terminal/ws.ts', () => ({
  broadcast: (msg: { type: string; payload: unknown }) => broadcasts.push({ type: msg.type, payload: msg.payload }),
  makeMessage: (type: string, payload: unknown) => ({ type, id: 'x', payload, timestamp: 0 }),
}))

const { secretRoutes } = await import('./secrets.ts')

const vault = makeVaultIdentity()
let fake: FakeVault | null = null
const savedDevMode = process.env.POCKETDEV_DEV_MODE
const savedSocket = process.env.POCKETDEV_VAULT_SOCKET

beforeEach(() => {
  process.env.POCKETDEV_DEV_MODE = '1' // skip device auth; auth has its own tests
  rows.clear()
  broadcasts.length = 0
})
afterEach(() => {
  fake?.stop()
  fake = null
  delete process.env.POCKETDEV_VAULT_SOCKET
})
afterAll(() => {
  if (savedDevMode === undefined) delete process.env.POCKETDEV_DEV_MODE
  else process.env.POCKETDEV_DEV_MODE = savedDevMode
  if (savedSocket !== undefined) process.env.POCKETDEV_VAULT_SOCKET = savedSocket
})

function useFakeVault(handler: Parameters<typeof startFakeVault>[0]) {
  fake = startFakeVault(handler)
  process.env.POCKETDEV_VAULT_SOCKET = fake.socketPath
  return fake
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const readJson = (res: Response): Promise<any> => res.json()

const call = (method: string, path: string, body?: unknown) =>
  secretRoutes.handle(new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))

async function addRow(overrides: Partial<SecretRequestRow> = {}) {
  const row = { ...signedToRow(await vault.signedRequest()), ...overrides }
  rows.set(row.id, row)
  return row
}

const deny = (id: string, hash = 'ab'.repeat(32)) => ({
  v: 1, requestId: id, requestHash: hash, decision: 'deny', sealed: null,
  signedAt: Date.now(), approvalKeyId: 'k', signature: '',
})

describe('auth', () => {
  test('401 without a device token', async () => {
    delete process.env.POCKETDEV_DEV_MODE
    const res = await call('GET', '/secrets/requests')
    expect(res.status).toBe(401)
  })
})

describe('GET /secrets/vault', () => {
  test('reports an unreachable vault without failing', async () => {
    process.env.POCKETDEV_VAULT_SOCKET = '/nonexistent/vault.sock'
    const res = await call('GET', '/secrets/vault')
    expect(res.status).toBe(200)
    const body = await readJson(res)
    expect(body).toMatchObject({ reachable: false, socketPath: '/nonexistent/vault.sock', info: null })
    expect(body.error).toContain('vault not installed or not running')
  })

  test('returns vault info when reachable', async () => {
    useFakeVault(() => json(vault.info))
    const body = await readJson(await call('GET', '/secrets/vault'))
    expect(body).toMatchObject({ reachable: true, info: vault.info, error: null })
  })
})

describe('GET /secrets/requests', () => {
  test('lists live pending and recent resolved, newest first, hides expired pending', async () => {
    const now = Date.now()
    const older = await addRow({ createdAt: now - 2000 })
    const resolved = await addRow({ createdAt: now - 1000, status: 'approved', detail: 'exit 0', resolvedAt: now })
    const expired = await addRow({ createdAt: now - 500, expiresAt: now - 1 })
    const newest = await addRow({ createdAt: now })
    const body = await readJson(await call('GET', '/secrets/requests'))
    const ids = body.requests.map((r: { descriptor: { id: string } }) => r.descriptor.id)
    expect(ids).toEqual([newest.id, resolved.id, older.id])
    expect(ids).not.toContain(expired.id)
    expect(body.requests[1]).toMatchObject({ status: 'approved', detail: 'exit 0' })
  })

  test('GET by id, and 404', async () => {
    const row = await addRow()
    const ok = await call('GET', `/secrets/requests/${row.id}`)
    expect((await readJson(ok)).request.descriptor.id).toBe(row.id)
    expect((await call('GET', '/secrets/requests/sr_missing')).status).toBe(404)
  })
})

describe('POST /secrets/requests/:id/respond', () => {
  test('forwards to the vault, records the outcome and broadcasts it', async () => {
    const row = await addRow()
    const fv = useFakeVault(() => json({ status: 'denied', detail: null }))
    const res = await call('POST', `/secrets/requests/${row.id}/respond`, deny(row.id))
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ status: 'denied', detail: null })
    expect(fv.requests[0]!.path).toBe(`/v1/requests/${row.id}/respond`)
    expect(rows.get(row.id)?.status).toBe('denied')
    expect(broadcasts).toEqual([{ type: 'secret.resolved', payload: { id: row.id, status: 'denied', detail: null } }])
  })

  test('404 unknown, 409 not pending, 410 expired, 400 id mismatch — without calling the vault', async () => {
    const fv = useFakeVault(() => json({ status: 'denied', detail: null }))
    expect((await call('POST', '/secrets/requests/sr_none/respond', deny('sr_none'))).status).toBe(404)
    const done = await addRow({ status: 'approved' })
    expect((await call('POST', `/secrets/requests/${done.id}/respond`, deny(done.id))).status).toBe(409)
    const old = await addRow({ expiresAt: Date.now() - 1 })
    expect((await call('POST', `/secrets/requests/${old.id}/respond`, deny(old.id))).status).toBe(410)
    const row = await addRow()
    expect((await call('POST', `/secrets/requests/${row.id}/respond`, deny('sr_other'))).status).toBe(400)
    expect(fv.requests).toHaveLength(0)
  })

  test('rejects malformed approvals', async () => {
    const row = await addRow()
    const res = await call('POST', `/secrets/requests/${row.id}/respond`, { ...deny(row.id), decision: 'maybe' })
    expect(res.status).toBe(422)
  })

  test('passes vault errors through, and 502 when the vault is unreachable', async () => {
    const row = await addRow()
    useFakeVault(() => json({ error: 'approval signature does not verify' }, 403))
    const res = await call('POST', `/secrets/requests/${row.id}/respond`, deny(row.id))
    expect(res.status).toBe(403)
    expect((await readJson(res)).error).toBe('approval signature does not verify')
    expect(rows.get(row.id)?.status).toBe('pending')

    fake!.stop()
    fake = null
    process.env.POCKETDEV_VAULT_SOCKET = '/nonexistent/vault.sock'
    expect((await call('POST', `/secrets/requests/${row.id}/respond`, deny(row.id))).status).toBe(502)
  })

  test('a vault 410 marks the request expired here too', async () => {
    const row = await addRow()
    useFakeVault(() => json({ error: 'expired' }, 410))
    expect((await call('POST', `/secrets/requests/${row.id}/respond`, deny(row.id))).status).toBe(410)
    expect(rows.get(row.id)?.status).toBe('expired')
    expect(broadcasts[0]?.type).toBe('secret.resolved')
  })
})

describe('POST /secrets/vault/pair', () => {
  const pairBody = { v: 1, pairingId: 'a1'.repeat(16), approvalPub: '04' + 'ab'.repeat(64), deviceName: 'iPhone', mac: 'cd'.repeat(32) }

  test('relays to the vault and returns its answer', async () => {
    const fv = useFakeVault(() => json({ approvalKeyId: '0123456789abcdef', mac: 'ef'.repeat(32) }))
    const res = await call('POST', '/secrets/vault/pair', pairBody)
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ approvalKeyId: '0123456789abcdef', mac: 'ef'.repeat(32) })
    expect(fv.requests[0]).toMatchObject({ method: 'POST', path: '/v1/pair', body: pairBody })
  })

  test('passes pairing errors through and validates the body', async () => {
    useFakeVault(() => json({ error: 'pairing code expired' }, 410))
    const res = await call('POST', '/secrets/vault/pair', pairBody)
    expect(res.status).toBe(410)
    expect((await readJson(res)).error).toBe('pairing code expired')
    expect((await call('POST', '/secrets/vault/pair', { ...pairBody, approvalPub: 'xyz' })).status).toBe(422)
  })
})
