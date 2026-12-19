import { Elysia, t } from 'elysia'
import type { SecretApproval, SecretRequestStatus, VaultPairRequest, VaultStatus } from '@pocketdev/shared/types'
import { authenticateRequest } from '../services/auth/auth.ts'
import {
  getPendingSecretRequestRows,
  getRecentResolvedSecretRequestRows,
  getSecretRequestRow,
  resolveSecretRequestRow,
} from '../db/index.ts'
import { broadcast, makeMessage } from '../services/terminal/ws.ts'
import { rowToRecord } from '../services/secrets/records.ts'
import {
  VaultError,
  getVaultInfo,
  pairWithVault,
  respondToVaultRequest,
  vaultSocketPath,
} from '../services/secrets/vault-client.ts'

/**
 * Secret requests (see docs/secrets/STATUS.md). The agent relays between the
 * phone and the vault; it never sees a secret. Mounted under /PocketDev/api.
 */

const HEX = '^[0-9a-f]*$'

const sealedSchema = t.Object({
  v: t.Literal(1),
  epk: t.String({ pattern: HEX, minLength: 64, maxLength: 64 }),
  nonce: t.String({ pattern: HEX, minLength: 48, maxLength: 48 }),
  ct: t.String({ pattern: HEX, minLength: 32, maxLength: 65_536 }),
})

const approvalSchema = t.Object({
  v: t.Literal(1),
  requestId: t.String({ maxLength: 64 }),
  requestHash: t.String({ pattern: HEX, maxLength: 64 }),
  decision: t.Union([t.Literal('approve'), t.Literal('deny')]),
  sealed: t.Union([sealedSchema, t.Null()]),
  signedAt: t.Number(),
  approvalKeyId: t.String({ maxLength: 64 }),
  // May be empty for a deny: the vault treats an unsigned deny like a dropped request.
  signature: t.String({ pattern: HEX, maxLength: 512 }),
})

const pairSchema = t.Object({
  v: t.Literal(1),
  pairingId: t.String({ pattern: HEX, maxLength: 64 }),
  approvalPub: t.String({ pattern: HEX, minLength: 130, maxLength: 130 }),
  deviceName: t.String({ maxLength: 200 }),
  mac: t.String({ pattern: HEX, minLength: 64, maxLength: 64 }),
})

/** Map a vault error onto our response: 502 when unreachable, else the vault's status. */
function vaultFailure(set: { status?: number | string }, err: unknown) {
  if (err instanceof VaultError) {
    set.status = err.unreachable ? 502 : err.status
    return { error: err.message }
  }
  set.status = 502
  return { error: err instanceof Error ? err.message : String(err) }
}

export const secretRoutes = new Elysia({ prefix: '/secrets' })

  // GET /secrets/vault: is a vault installed and reachable, and which keys are paired.
  .get('/vault', async ({ request, set }): Promise<VaultStatus | { error: string }> => {
    if (!(await authenticateRequest(request.headers.get('authorization')))) {
      set.status = 401
      return { error: 'Unauthorized' }
    }
    const socketPath = vaultSocketPath()
    try {
      const info = await getVaultInfo(socketPath)
      return { reachable: true, socketPath, info, error: null }
    } catch (err) {
      return { reachable: false, socketPath, info: null, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // POST /secrets/vault/pair: relay a pairing request; the vault and phone check each other's MACs.
  .post('/vault/pair', async ({ request, set, body }) => {
    if (!(await authenticateRequest(request.headers.get('authorization')))) {
      set.status = 401
      return { error: 'Unauthorized' }
    }
    try {
      return await pairWithVault(body as VaultPairRequest)
    } catch (err) {
      return vaultFailure(set, err)
    }
  }, { body: pairSchema })

  // GET /secrets/requests: pending requests plus the 20 most recent resolved, newest first.
  .get('/requests', async ({ request, set }) => {
    if (!(await authenticateRequest(request.headers.get('authorization')))) {
      set.status = 401
      return { error: 'Unauthorized' }
    }
    const now = Date.now()
    const pending = getPendingSecretRequestRows().filter((r) => r.expiresAt > now)
    const resolved = getRecentResolvedSecretRequestRows(20)
    const requests = [...pending, ...resolved]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(rowToRecord)
    return { requests }
  })

  // GET /secrets/requests/:id
  .get('/requests/:id', async ({ request, set, params }) => {
    if (!(await authenticateRequest(request.headers.get('authorization')))) {
      set.status = 401
      return { error: 'Unauthorized' }
    }
    const row = getSecretRequestRow(params.id)
    if (!row) {
      set.status = 404
      return { error: 'Request not found' }
    }
    return { request: rowToRecord(row) }
  }, { params: t.Object({ id: t.String({ maxLength: 64 }) }) })

  // POST /secrets/requests/:id/respond: pass the phone's signed answer to the vault.
  .post('/requests/:id/respond', async ({ request, set, params, body }) => {
    if (!(await authenticateRequest(request.headers.get('authorization')))) {
      set.status = 401
      return { error: 'Unauthorized' }
    }
    const approval = body as SecretApproval
    if (approval.requestId !== params.id) {
      set.status = 400
      return { error: 'requestId does not match the URL' }
    }
    const row = getSecretRequestRow(params.id)
    if (!row) {
      set.status = 404
      return { error: 'Request not found' }
    }
    if (row.status !== 'pending') {
      set.status = 409
      return { error: `Request is already ${row.status}` }
    }
    if (row.expiresAt <= Date.now()) {
      set.status = 410
      return { error: 'Request has expired' }
    }

    let result: { status: SecretRequestStatus; detail: string | null }
    try {
      result = await respondToVaultRequest(params.id, approval)
    } catch (err) {
      // Expired at the vault: record it here too. (On 409 the bridge picks up the real outcome.)
      if (err instanceof VaultError && err.status === 410 && resolveSecretRequestRow(params.id, 'expired', null, Date.now())) {
        broadcast(makeMessage('secret.resolved', { id: params.id, status: 'expired', detail: null }))
      }
      return vaultFailure(set, err)
    }

    if (resolveSecretRequestRow(params.id, result.status, result.detail ?? null, Date.now())) {
      broadcast(makeMessage('secret.resolved', { id: params.id, status: result.status, detail: result.detail ?? null }))
    }
    return { status: result.status, detail: result.detail ?? null }
  }, {
    params: t.Object({ id: t.String({ maxLength: 64 }) }),
    body: approvalSchema,
  })
