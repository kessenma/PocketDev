import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bytesToHex,
  generateKeypair,
  generateBoxKeypair,
  newSecretRequestId,
  secretRequestHash,
  sign,
  vaultKeyId,
  vaultRequestSigningMessage,
} from '@pocketdev/shared/crypto'
import type { SecretRequestDescriptor, SignedSecretRequest, VaultInfo } from '@pocketdev/shared/types'

/** A vault identity with real keys, for signing test requests. */
export function makeVaultIdentity() {
  const signKeys = generateKeypair()
  const box = generateBoxKeypair()
  const vaultSignPub = bytesToHex(signKeys.publicKey)
  const info: VaultInfo = {
    version: 'test',
    vaultSignPub,
    vaultBoxPub: box.publicKey,
    vaultKeyId: vaultKeyId(vaultSignPub),
    host: 'testhost',
    runAs: 'dev',
    pairedKeys: [],
  }

  async function signedRequest(overrides: Partial<SecretRequestDescriptor> = {}, now = Date.now()): Promise<SignedSecretRequest> {
    const descriptor: SecretRequestDescriptor = {
      v: 1,
      id: newSecretRequestId(),
      kind: 'run',
      name: 'api-key',
      argv: ['tool', 'login'],
      executable: '/usr/bin/tool',
      executableSha256: 'ab'.repeat(32),
      cwd: '/home/dev',
      reason: 'test',
      requester: { user: 'dev', label: null },
      host: 'testhost',
      runAs: 'dev',
      createdAt: now,
      expiresAt: now + 300_000,
      vaultKeyId: info.vaultKeyId,
      ...overrides,
    }
    const hash = secretRequestHash(descriptor)
    const sig = await sign(vaultRequestSigningMessage(hash), signKeys.privateKey)
    return { descriptor, hash, vaultSignature: bytesToHex(sig) }
  }

  return { info, signedRequest }
}

export interface FakeVault {
  socketPath: string
  requests: { method: string; path: string; body: unknown }[]
  stop(): void
}

/** Serve `handler` as HTTP on a fresh unix socket. */
export function startFakeVault(handler: (req: Request, body: unknown) => Response | Promise<Response>): FakeVault {
  const dir = mkdtempSync(join(tmpdir(), 'pd-vault-'))
  const socketPath = join(dir, 'vault.sock')
  const requests: FakeVault['requests'] = []
  const server = Bun.serve({
    unix: socketPath,
    async fetch(req) {
      const url = new URL(req.url)
      const text = req.method === 'POST' ? await req.text() : ''
      const body = text ? JSON.parse(text) : undefined
      requests.push({ method: req.method, path: url.pathname + url.search, body })
      return handler(req, body)
    },
  })
  return {
    socketPath,
    requests,
    stop() {
      server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
