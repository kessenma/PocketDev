import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Server } from 'bun'
import type {
  SecretApproval,
  VaultInfo,
  VaultPairRequest,
  VaultRunEvent,
  VaultRunRequest,
} from '@pocketdev/shared/types'
import { VERSION, type VaultConfig } from './config.ts'
import { VaultError } from './errors.ts'
import { runApproved, stageExecutable } from './exec.ts'
import { Pairing } from './pairing.ts'
import { RequestManager } from './requests.ts'
import { AuditLog, ensureDataDir, loadOrCreateKeys, PairedKeyStore, type VaultKeys } from './store.ts'

/**
 * Two HTTP servers on unix sockets:
 *   public (run/vault.sock, 0666): the `secret` command and the PocketDev agent
 *   admin  (data/admin.sock, 0600 in a 0700 dir): pairing and key management, root/vault user only
 *
 * Nothing on the public socket is trusted: approvals must carry a signature from
 * a paired phone, and pairing needs the one-time secret only the admin socket hands out.
 */

const MAX_BODY = 256 * 1024
const MAX_PENDING_WAIT_MS = 25_000

export interface VaultServers {
  publicServer: Server<undefined>
  adminServer: Server<undefined>
  manager: RequestManager
  pairing: Pairing
  keys: VaultKeys
  stop: () => void
}

function errorResponse(err: unknown): Response {
  if (err instanceof VaultError) return Response.json({ error: err.message }, { status: err.status })
  console.error('[vault] unexpected error:', err)
  return Response.json({ error: 'internal error' }, { status: 500 })
}

async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T
  } catch {
    throw new VaultError(400, 'body must be JSON')
  }
}

type Handler = (req: Request, server: Server<undefined>) => Promise<Response> | Response

function listenUnix(path: string, mode: number, fetch: Handler): Server<undefined> {
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path)) unlinkSync(path)
  const server = Bun.serve({ unix: path, fetch, maxRequestBodySize: MAX_BODY })
  chmodSync(path, mode)
  return server
}

export function startVault(cfg: VaultConfig): VaultServers {
  ensureDataDir(cfg.dataDir)
  const keys = loadOrCreateKeys(cfg.dataDir)
  const paired = new PairedKeyStore(cfg.dataDir)
  const audit = new AuditLog(cfg.dataDir)
  const manager = new RequestManager(cfg, keys, paired, audit)
  const pairing = new Pairing(keys, paired, cfg.host, cfg.pairingTtlMs)

  const info = (): VaultInfo => ({
    version: VERSION,
    vaultSignPub: keys.signPub,
    vaultBoxPub: keys.boxPub,
    vaultKeyId: keys.keyId,
    host: cfg.host,
    runAs: cfg.runAs,
    pairedKeys: paired.list().map(({ id, deviceName, pairedAt }) => ({ id, deviceName, pairedAt })),
  })

  const handleRun = async (req: Request): Promise<Response> => {
    const body = await readJson<VaultRunRequest>(req)
    const created = await manager.create(body)
    const { signed, resolved } = created
    const id = signed.descriptor.id
    const enc = new TextEncoder()
    const toB64 = (c: Uint8Array) => Buffer.from(c).toString('base64')

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let open = true
        const send = (e: VaultRunEvent) => {
          if (!open) return
          try {
            controller.enqueue(enc.encode(JSON.stringify(e) + '\n'))
          } catch {
            open = false
          }
        }
        const abort = new AbortController()
        req.signal.addEventListener('abort', () => {
          open = false
          manager.cancel(id)
          abort.abort()
        })

        send({ type: 'pending', request: signed })
        const outcome = await created.outcome
        try {
          if (outcome.status === 'cancelled') return
          if (outcome.status !== 'approved') {
            send({ type: outcome.status })
            return
          }
          send({ type: 'approved' })
          if (signed.descriptor.kind === 'reveal') {
            send({ type: 'secret', value: outcome.secret })
            manager.setDetail(id, 'revealed')
            return
          }
          const staged = await stageExecutable(id, resolved!, cfg)
          try {
            const result = await runApproved(
              {
                kind: signed.descriptor.kind as 'run' | 'sudo',
                executable: staged.path,
                argv: signed.descriptor.argv,
                cwd: signed.descriptor.cwd,
                secret: outcome.secret,
                onStdout: (c) => send({ type: 'stdout', data: toB64(c) }),
                onStderr: (c) => send({ type: 'stderr', data: toB64(c) }),
                signal: abort.signal,
              },
              cfg,
            )
            send({ type: 'exit', code: result.code, signal: result.signal })
            manager.setDetail(id, result.signal ? `killed by ${result.signal}` : `exit ${result.code}`)
          } finally {
            staged.cleanup()
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          manager.markFailed(id, message)
          send({ type: 'error', message })
        } finally {
          open = false
          try {
            controller.close()
          } catch {
            /* already closed */
          }
        }
      },
    })
    return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } })
  }

  const publicFetch = async (req: Request, server: Server<undefined>): Promise<Response> => {
    try {
      const url = new URL(req.url)
      const path = url.pathname
      // Long polls and run streams can sit idle for minutes.
      if (path === '/v1/pending' || path === '/v1/run') server.timeout(req, 0)
      if (req.method === 'GET' && path === '/v1/info') return Response.json(info())
      if (req.method === 'GET' && path === '/v1/pending') {
        const since = Number(url.searchParams.get('since') ?? '0') || 0
        const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? '0') || 0, 0), MAX_PENDING_WAIT_MS)
        return Response.json(await manager.waitForChange(since, wait))
      }
      if (req.method === 'POST' && path === '/v1/run') return await handleRun(req)
      if (req.method === 'POST' && path === '/v1/pair') {
        return Response.json(pairing.complete(await readJson<VaultPairRequest>(req)))
      }
      const respond = path.match(/^\/v1\/requests\/(sr_[0-9a-f]{32})\/respond$/)
      if (req.method === 'POST' && respond) {
        return Response.json(manager.respond(respond[1]!, await readJson<SecretApproval>(req)))
      }
      return Response.json({ error: 'not found' }, { status: 404 })
    } catch (err) {
      return errorResponse(err)
    }
  }

  const adminFetch = async (req: Request): Promise<Response> => {
    try {
      const path = new URL(req.url).pathname
      if (req.method === 'POST' && path === '/v1/admin/pairing') return Response.json(pairing.createOffer())
      if (req.method === 'GET' && path === '/v1/admin/keys') return Response.json(info().pairedKeys)
      const del = path.match(/^\/v1\/admin\/keys\/([0-9a-f]{16})$/)
      if (req.method === 'DELETE' && del) {
        const removed = paired.remove(del[1]!)
        if (removed) audit.write({ event: 'unpaired', approvalKeyId: del[1] })
        return Response.json({ removed })
      }
      return Response.json({ error: 'not found' }, { status: 404 })
    } catch (err) {
      return errorResponse(err)
    }
  }

  mkdirSync(cfg.execDir, { recursive: true, mode: 0o755 })
  const adminServer = listenUnix(cfg.adminSocket, 0o600, adminFetch)
  const publicServer = listenUnix(cfg.publicSocket, 0o666, publicFetch)

  return {
    publicServer,
    adminServer,
    manager,
    pairing,
    keys,
    stop: () => {
      publicServer.stop(true)
      adminServer.stop(true)
      for (const p of [cfg.publicSocket, cfg.adminSocket]) if (existsSync(p)) unlinkSync(p)
    },
  }
}
