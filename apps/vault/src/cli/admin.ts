import QRCode from 'qrcode'
import { encodeVaultPairingOffer, formatFingerprint, vaultKeyId } from '@pocketdev/shared/crypto'
import type { VaultPairedKey, VaultPairingOffer } from '@pocketdev/shared/types'
import { defaultAdminSocket } from '../config.ts'

/** `pocketdev-vault pair | keys | unpair`: talk to the admin socket (root or the vault user only). */

async function admin<T>(path: string, init: RequestInit = {}, socket = defaultAdminSocket()): Promise<T> {
  let res: Response
  try {
    res = await fetch(`http://vault${path}`, { ...init, unix: socket } as RequestInit)
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'EACCES' || code === 'EPERM' || /permission/i.test(String(err))) {
      throw new Error('permission denied: run this with sudo')
    }
    throw new Error(`can't reach the vault admin socket at ${socket}: ${(err as Error).message}`)
  }
  const body = (await res.json()) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? res.statusText)
  return body
}

export async function pairCommand(): Promise<number> {
  const offer = await admin<VaultPairingOffer>('/v1/admin/pairing', { method: 'POST' })
  const url = encodeVaultPairingOffer(offer)
  const qr = await QRCode.toString(url, { type: 'terminal', small: true, errorCorrectionLevel: 'L' })
  const mins = Math.round((offer.expiresAt - Date.now()) / 60_000)
  process.stdout.write(
    `\nScan this in PocketDev: Settings → Secret vault → Pair vault.\n\n${qr}\n` +
      `Vault ${offer.host}, key ${formatFingerprint(vaultKeyId(offer.vaultSignPub))}\n` +
      `The phone should show the same key. This code works once and expires in ${mins} minutes.\n` +
      `Don't share or screenshot it: anyone who scans it before you can pair as you.\n\n`,
  )
  return 0
}

export async function keysCommand(): Promise<number> {
  const keys = await admin<VaultPairedKey[]>('/v1/admin/keys')
  if (!keys.length) {
    process.stdout.write('No phones paired. Run `sudo pocketdev-vault pair`.\n')
    return 0
  }
  for (const k of keys) {
    process.stdout.write(`${k.id}  ${k.deviceName}  paired ${new Date(k.pairedAt).toISOString()}\n`)
  }
  return 0
}

export async function unpairCommand(id: string | undefined): Promise<number> {
  if (!id || !/^[0-9a-f]{16}$/.test(id)) {
    process.stderr.write('Usage: sudo pocketdev-vault unpair <key id from `pocketdev-vault keys`>\n')
    return 64
  }
  const { removed } = await admin<{ removed: boolean }>(`/v1/admin/keys/${id}`, { method: 'DELETE' })
  process.stdout.write(removed ? `Unpaired ${id}.\n` : `No paired key ${id}.\n`)
  return removed ? 0 : 1
}
