import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  boxPublicKey,
  bytesToHex,
  generateBoxKeypair,
  generateKeypair,
  hexToBytes,
  sign,
  vaultKeyId,
} from '@pocketdev/shared/crypto'
import type { VaultPairedKey } from '@pocketdev/shared/types'

/**
 * Everything the vault keeps on disk, all inside data/ (0700, vault user):
 *   keys.json         Ed25519 signing key + X25519 box key
 *   paired-keys.json  phones allowed to approve, by P-256 public key
 *   audit.log         one JSON line per event; never contains a secret
 */

export interface VaultKeys {
  signPub: string
  signPriv: string
  boxPub: string
  boxPriv: string
  keyId: string
}

export interface PairedKey extends VaultPairedKey {
  publicKey: string
}

function writeJsonPrivate(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
  chmodSync(path, 0o600)
}

export function ensureDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  chmodSync(dataDir, 0o700)
}

export function loadOrCreateKeys(dataDir: string): VaultKeys {
  const path = join(dataDir, 'keys.json')
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { signPub: string; signPriv: string; boxPriv: string }
    return {
      signPriv: raw.signPriv,
      signPub: raw.signPub,
      boxPriv: raw.boxPriv,
      boxPub: boxPublicKey(raw.boxPriv),
      keyId: vaultKeyId(raw.signPub),
    }
  }
  const signing = generateKeypair()
  const box = generateBoxKeypair()
  const keys: VaultKeys = {
    signPriv: bytesToHex(signing.privateKey),
    signPub: bytesToHex(signing.publicKey),
    boxPriv: box.privateKey,
    boxPub: box.publicKey,
    keyId: vaultKeyId(bytesToHex(signing.publicKey)),
  }
  writeJsonPrivate(path, { signPub: keys.signPub, signPriv: keys.signPriv, boxPriv: keys.boxPriv, createdAt: Date.now() })
  return keys
}

export async function signWithVault(keys: VaultKeys, message: Uint8Array): Promise<string> {
  return bytesToHex(await sign(message, hexToBytes(keys.signPriv)))
}

export class PairedKeyStore {
  private readonly path: string
  private keys: PairedKey[]

  constructor(dataDir: string) {
    this.path = join(dataDir, 'paired-keys.json')
    this.keys = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as PairedKey[]) : []
  }

  list(): PairedKey[] {
    return [...this.keys]
  }

  get(id: string): PairedKey | undefined {
    return this.keys.find((k) => k.id === id)
  }

  add(key: PairedKey): void {
    this.keys = [...this.keys.filter((k) => k.id !== key.id), key]
    writeJsonPrivate(this.path, this.keys)
  }

  remove(id: string): boolean {
    const before = this.keys.length
    this.keys = this.keys.filter((k) => k.id !== id)
    if (this.keys.length === before) return false
    writeJsonPrivate(this.path, this.keys)
    return true
  }
}

export type AuditEvent = Record<string, unknown> & { event: string }

export class AuditLog {
  private readonly path: string
  constructor(dataDir: string) {
    this.path = join(dataDir, 'audit.log')
  }

  write(entry: AuditEvent): void {
    try {
      appendFileSync(this.path, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 })
    } catch (err) {
      console.error('[vault] audit log write failed:', err)
    }
  }
}
