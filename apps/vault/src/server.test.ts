import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SignedSecretRequest, VaultInfo, VaultPairingOffer, VaultPendingResponse } from '@pocketdev/shared/types'
import type { VaultConfig } from './config.ts'
import { EXIT, runSecret } from './cli/secret.ts'
import { buildCommand } from './exec.ts'
import { startVault, type VaultServers } from './server.ts'
import { fakePhone, tempConfig } from './test-helpers.ts'

let cfg: VaultConfig
let cleanup: () => void
let vault: VaultServers

beforeEach(() => {
  ;({ cfg, cleanup } = tempConfig())
  vault = startVault(cfg)
})
afterEach(() => {
  vault.stop()
  cleanup()
})

const call = async <T>(socket: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> => {
  const res = await fetch(`http://vault${path}`, { ...init, unix: socket } as RequestInit)
  return { status: res.status, body: (await res.json()) as T }
}
const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })

/** Pair through the admin socket, as `sudo pocketdev-vault pair` + the phone would. */
async function pair() {
  const phone = fakePhone()
  const { body: offer } = await call<VaultPairingOffer>(cfg.adminSocket, '/v1/admin/pairing', { method: 'POST' })
  const res = await call<{ approvalKeyId: string }>(cfg.publicSocket, '/v1/pair', post(phone.pairRequest(offer)))
  expect(res.status).toBe(200)
  return phone
}

/** Play the agent: wait for the next pending request. */
async function nextPending(since = 0): Promise<SignedSecretRequest> {
  for (let i = 0; i < 50; i++) {
    const { body } = await call<VaultPendingResponse>(cfg.publicSocket, `/v1/pending?since=${since}&wait=2000`)
    if (body.pending.length) return body.pending[0]!
    since = body.version
  }
  throw new Error('no pending request')
}

function capture() {
  const out: Uint8Array[] = []
  let err = ''
  return {
    io: {
      stdout: (b: Uint8Array | string) => void out.push(typeof b === 'string' ? new TextEncoder().encode(b) : b),
      stderr: (s: string) => void (err += s),
    },
    stdout: () => Buffer.concat(out).toString(),
    stderr: () => err,
  }
}

function writeScript(name: string, body: string): string {
  const path = join(cfg.root, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

describe('sockets', () => {
  test('public socket is world-connectable, admin socket is owner-only', () => {
    expect(statSync(cfg.publicSocket).mode & 0o777).toBe(0o666)
    expect(statSync(cfg.adminSocket).mode & 0o777).toBe(0o600)
    expect(statSync(cfg.dataDir).mode & 0o777).toBe(0o700)
  })

  test('info shows keys and paired phones', async () => {
    await pair()
    const { body } = await call<VaultInfo>(cfg.publicSocket, '/v1/info')
    expect(body.vaultKeyId).toBe(vault.keys.keyId)
    expect(body.pairedKeys).toHaveLength(1)
    expect(JSON.stringify(body)).not.toContain(vault.keys.boxPriv)
  })

  test('pairing endpoints are not on the public socket', async () => {
    expect((await call(cfg.publicSocket, '/v1/admin/pairing', { method: 'POST' })).status).toBe(404)
  })
})

describe('secret run, end to end', () => {
  test('the command gets the secret on stdin; the caller gets only its output', async () => {
    const phone = await pair()
    const tool = writeScript('tool.sh', 'read s; echo "got ${#s} chars in $(pwd)"; echo warn >&2; exit 3')
    const cli = capture()
    const running = runSecret(['run', 'api-key', '--reason', 'testing', '--', tool, 'arg1'], cli.io, cfg.publicSocket)

    const req = await nextPending()
    expect(req.descriptor.argv).toEqual([req.descriptor.argv[0]!, 'arg1'])
    expect(req.descriptor.reason).toBe('testing')
    const answer = await call<{ status: string }>(
      cfg.publicSocket,
      `/v1/requests/${req.descriptor.id}/respond`,
      post(phone.approve(req, 'hunter2-secret', vault.keys.boxPub)),
    )
    expect(answer.body.status).toBe('approved')

    expect(await running).toBe(3)
    expect(cli.stdout()).toBe(`got 14 chars in ${process.cwd()}\n`)
    expect(cli.stdout()).not.toContain('hunter2')
    expect(cli.stderr()).toContain('waiting for approval')
    expect(cli.stderr()).toContain('warn')
    // The staged copy is cleaned up, and the outcome is recorded without the secret.
    expect(readdirSync(cfg.execDir)).toEqual([])
    const snap = await call<VaultPendingResponse>(cfg.publicSocket, '/v1/pending?since=0')
    expect(snap.body.resolved).toEqual([{ id: req.descriptor.id, status: 'approved', detail: 'exit 3' }])
    const audit = readFileSync(join(cfg.dataDir, 'audit.log'), 'utf8')
    expect(audit).toContain('"event":"approved"')
    expect(audit).not.toContain('hunter2')
  })

  test('denied on the phone', async () => {
    const phone = await pair()
    const tool = writeScript('tool.sh', 'echo should-not-run')
    const cli = capture()
    const running = runSecret(['run', 'k', '--', tool], cli.io, cfg.publicSocket)
    const req = await nextPending()
    await call(cfg.publicSocket, `/v1/requests/${req.descriptor.id}/respond`, post(phone.deny(req, false)))
    expect(await running).toBe(EXIT.denied)
    expect(cli.stdout()).toBe('')
  })

  test('runs the bytes that were approved, even if the file changes afterwards', async () => {
    const phone = await pair()
    const tool = writeScript('tool.sh', 'echo original')
    const cli = capture()
    const running = runSecret(['run', 'k', '--', tool], cli.io, cfg.publicSocket)
    const req = await nextPending()
    // The copy is staged as soon as the request is made.
    expect(readdirSync(cfg.execDir)).toEqual([req.descriptor.id])
    writeScript('tool.sh', 'echo swapped')
    await call(cfg.publicSocket, `/v1/requests/${req.descriptor.id}/respond`, post(phone.approve(req, 's', vault.keys.boxPub)))
    expect(await running).toBe(0)
    expect(cli.stdout()).toBe('original\n')
    expect(readdirSync(cfg.execDir)).toEqual([])
  })

  test('a denied request removes its staged copy', async () => {
    const phone = await pair()
    const running = runSecret(['run', 'k', '--', writeScript('tool.sh', 'true')], capture().io, cfg.publicSocket)
    const req = await nextPending()
    await call(cfg.publicSocket, `/v1/requests/${req.descriptor.id}/respond`, post(phone.deny(req, false)))
    await running
    expect(readdirSync(cfg.execDir)).toEqual([])
  })

  test('the command runs in the requested directory', async () => {
    const phone = await pair()
    const sub = join(cfg.root, 'work dir')
    mkdirSync(sub)
    const tool = writeScript('pwd.sh', 'read s; pwd -P')
    const cli = capture()
    const body = JSON.stringify({ kind: 'run', name: 'k', argv: [tool], cwd: sub, reason: '' })
    const res = fetch('http://vault/v1/run', { method: 'POST', body, unix: cfg.publicSocket } as RequestInit)
    const req = await nextPending()
    await call(cfg.publicSocket, `/v1/requests/${req.descriptor.id}/respond`, post(phone.approve(req, 's', vault.keys.boxPub)))
    const lines = (await (await res).text()).trim().split('\n').map((l) => JSON.parse(l))
    const out = lines.filter((l) => l.type === 'stdout').map((l) => Buffer.from(l.data, 'base64').toString()).join('')
    expect(out.trim()).toBe(realpathSync(sub))
    void cli
  })

  test('reveal prints the value', async () => {
    const phone = await pair()
    const cli = capture()
    const running = runSecret(['reveal', 'apple-2fa', '--reason', 'login'], cli.io, cfg.publicSocket)
    const req = await nextPending()
    expect(req.descriptor.kind).toBe('reveal')
    await call(cfg.publicSocket, `/v1/requests/${req.descriptor.id}/respond`, post(phone.approve(req, '123456', vault.keys.boxPub)))
    expect(await running).toBe(0)
    expect(cli.stdout()).toBe('123456\n')
  })

  test('a caller that goes away cancels its request', async () => {
    const tool = writeScript('tool.sh', 'true')
    const body = JSON.stringify({ kind: 'run', name: 'k', argv: [tool], cwd: cfg.root, reason: '' })
    const abort = new AbortController()
    const res = await fetch('http://vault/v1/run', { method: 'POST', body, unix: cfg.publicSocket, signal: abort.signal } as RequestInit)
    const reader = res.body!.getReader()
    await reader.read() // the pending event
    abort.abort()
    for (let i = 0; i < 40 && vault.manager.pendingCount() > 0; i++) await Bun.sleep(25)
    expect(vault.manager.pendingCount()).toBe(0)
    const snap = await call<VaultPendingResponse>(cfg.publicSocket, '/v1/pending?since=0')
    expect(snap.body.resolved[0]!.status).toBe('cancelled')
  })

  test('the CLI reports a missing vault clearly', async () => {
    const cli = capture()
    const code = await runSecret(['run', 'k', '--', '/bin/echo'], cli.io, join(cfg.root, 'nope.sock'))
    expect(code).toBe(EXIT.unavailable)
    expect(cli.stderr()).toContain("can't reach the vault")
  })

  test('usage errors', async () => {
    const cli = capture()
    expect(await runSecret(['run', 'k'], cli.io, cfg.publicSocket)).toBe(EXIT.usage)
    expect(await runSecret(['run', '--', '/bin/echo'], cli.io, cfg.publicSocket)).toBe(EXIT.usage)
    expect(await runSecret(['frobnicate'], cli.io, cfg.publicSocket)).toBe(EXIT.usage)
    expect(await runSecret(['run', 'k', '--', 'definitely-not-a-command-xyz'], cli.io, cfg.publicSocket)).toBe(127)
  })
})

describe('buildCommand', () => {
  test('runs as the configured user with a clean environment, entering cwd as that user', () => {
    const other = { ...cfg, sameUser: false, runAs: 'dev', runAsHome: '/Users/dev' }
    const cmd = buildCommand({ kind: 'run', executable: '/x/tool', argv: ['/orig/tool', 'a'], cwd: '/Users/dev/proj' }, other)
    expect(cmd.slice(0, 7)).toEqual(['/usr/bin/sudo', '-n', '-u', 'dev', '--', '/usr/bin/env', '-i'])
    expect(cmd).toContain('HOME=/Users/dev')
    expect(cmd.find((a) => a.startsWith('PATH='))).toStartWith('PATH=/usr/bin:/bin')
    expect(cmd.slice(-4)).toEqual(['pocketdev-vault', '/Users/dev/proj', '/x/tool', 'a'])
  })

  test('sudo kind always asks sudo for the password', () => {
    const cmd = buildCommand({ kind: 'sudo', executable: '/x/tool', argv: ['/orig/tool', 'a'], cwd: '/tmp' }, cfg)
    expect(cmd.slice(-9)).toEqual(['/tmp', '/usr/bin/sudo', '-k', '-S', '-p', '', '--', '/x/tool', 'a'])
  })
})

test('stop removes the sockets', () => {
  vault.stop()
  expect(existsSync(cfg.publicSocket)).toBe(false)
  vault = startVault(cfg) // afterEach stops it again
})
