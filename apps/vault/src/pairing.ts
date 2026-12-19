import {
  approvalKeyId,
  bytesToHex,
  isValidP256PublicKey,
  timingSafeEqualHex,
  vaultPairingMac,
} from '@pocketdev/shared/crypto'
import type { VaultPairingOffer, VaultPairRequest, VaultPairResult } from '@pocketdev/shared/types'
import type { PairedKeyStore, VaultKeys } from './store.ts'
import { VaultError } from './errors.ts'

const MAX_ATTEMPTS = 5

interface Offer {
  offer: VaultPairingOffer
  attempts: number
}

/**
 * One-time pairing offers. Created only through the admin socket (root or the
 * vault user), shown as a QR code, and completed by the phone through the agent.
 */
export class Pairing {
  private offers = new Map<string, Offer>()

  constructor(
    private readonly keys: VaultKeys,
    private readonly store: PairedKeyStore,
    private readonly host: string,
    private readonly ttlMs: number,
  ) {}

  createOffer(now = Date.now()): VaultPairingOffer {
    this.prune(now)
    const offer: VaultPairingOffer = {
      v: 1,
      pairingId: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
      secret: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
      vaultSignPub: this.keys.signPub,
      vaultBoxPub: this.keys.boxPub,
      host: this.host,
      expiresAt: now + this.ttlMs,
    }
    this.offers.set(offer.pairingId, { offer, attempts: 0 })
    return offer
  }

  complete(req: VaultPairRequest, now = Date.now()): VaultPairResult {
    this.prune(now)
    const entry = this.offers.get(req.pairingId)
    if (!entry) throw new VaultError(410, 'pairing code expired or unknown; run `sudo pocketdev-vault pair` again')
    if (!isValidP256PublicKey(req.approvalPub)) throw new VaultError(400, 'approvalPub is not a valid P-256 public key')
    const fields = {
      pairingId: req.pairingId,
      vaultSignPub: entry.offer.vaultSignPub,
      vaultBoxPub: entry.offer.vaultBoxPub,
      approvalPub: req.approvalPub,
    }
    if (!timingSafeEqualHex(req.mac, vaultPairingMac(entry.offer.secret, 'phone', fields))) {
      entry.attempts++
      if (entry.attempts >= MAX_ATTEMPTS) this.offers.delete(req.pairingId)
      throw new VaultError(403, 'pairing proof does not match this code')
    }
    this.offers.delete(req.pairingId)
    const id = approvalKeyId(req.approvalPub)
    const deviceName = String(req.deviceName ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, 64) || 'phone'
    this.store.add({ id, publicKey: req.approvalPub, deviceName, pairedAt: now })
    return { approvalKeyId: id, mac: vaultPairingMac(entry.offer.secret, 'vault', fields) }
  }

  private prune(now: number) {
    for (const [id, { offer }] of this.offers) if (offer.expiresAt <= now) this.offers.delete(id)
  }
}
