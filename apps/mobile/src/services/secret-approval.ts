/**
 * Phone-side checks and message assembly for secret requests. Pure functions so they can
 * be tested without the native module: signing is passed in.
 *
 * The agent is not trusted. Before the person can approve, the request must hash to what
 * the vault signed, carry a valid signature from the vault this phone paired with, and
 * still be pending and unexpired. The secret is sealed to the pinned vault key, and the
 * approval signature covers the request hash and the exact sealed secret.
 */
import {
  approvalKeyId as computeApprovalKeyId,
  sealSecret,
  secretApprovalMessage,
  secretRequestHash,
  timingSafeEqualHex,
  vaultKeyId as computeVaultKeyId,
  vaultPairingMac,
  vaultRequestSigningMessage,
  verify,
  hexToBytes,
  type SecretApprovalFields,
} from '@pocketdev/shared/crypto'
import type {
  SecretApproval,
  SecretRequestDescriptor,
  SecretRequestRecord,
  VaultPairingOffer,
  VaultPairRequest,
  VaultPairResult,
} from '@pocketdev/shared/types'
import type { PinnedVault } from './storage'

export type RequestProblem =
  | 'not_paired'
  | 'hash_mismatch'
  | 'bad_signature'
  | 'other_vault'
  | 'expired'
  | 'not_pending'

export interface RequestCheck {
  /** The request provably came from the paired vault, unaltered. */
  trusted: boolean
  /** Trusted, pending and unexpired. */
  canApprove: boolean
  problems: RequestProblem[]
}

const TRUST_PROBLEMS: RequestProblem[] = ['not_paired', 'hash_mismatch', 'bad_signature', 'other_vault']

export async function checkSecretRequest(
  record: SecretRequestRecord,
  pinned: PinnedVault | null,
  now = Date.now(),
): Promise<RequestCheck> {
  const problems: RequestProblem[] = []
  const d = record.descriptor
  if (!pinned) {
    problems.push('not_paired')
  } else {
    let hash: string | null = null
    try {
      hash = secretRequestHash(d)
    } catch {
      hash = null
    }
    if (!hash || hash !== record.hash) problems.push('hash_mismatch')
    if (d.vaultKeyId !== pinned.vaultKeyId) problems.push('other_vault')
    let signed = false
    if (hash) {
      try {
        signed = await verify(
          hexToBytes(record.vaultSignature),
          vaultRequestSigningMessage(hash),
          hexToBytes(pinned.vaultSignPub),
        )
      } catch {
        signed = false
      }
    }
    if (!signed) problems.push('bad_signature')
  }
  if (record.status !== 'pending') problems.push('not_pending')
  if (now >= d.expiresAt) problems.push('expired')
  const trusted = !problems.some((p) => TRUST_PROBLEMS.includes(p))
  return { trusted, canApprove: problems.length === 0, problems }
}

/** One message for the person, most serious problem first. Null when there is none. */
export function describeProblem(check: RequestCheck): string | null {
  const p = check.problems
  if (p.includes('not_paired')) return "This phone isn't paired with the vault on this server, so it can't check who sent this request."
  if (p.includes('hash_mismatch') || p.includes('bad_signature')) {
    return "This request isn't signed by your vault. Something between the vault and this phone made or changed it. Deny it."
  }
  if (p.includes('other_vault')) return 'This request comes from a different vault than the one this phone paired with. Deny it unless you just reinstalled the vault.'
  if (p.includes('expired')) return 'This request has expired.'
  return null
}

export function secretTitle(d: SecretRequestDescriptor): string {
  switch (d.kind) {
    case 'sudo':
      return `Login password for ${d.runAs} on ${d.host}`
    case 'reveal':
      return `Show ${d.name} to the program`
    default:
      return `Secret for ${d.name}`
  }
}

export function faceIdPrompt(d: SecretRequestDescriptor): string {
  return d.kind === 'sudo' ? `Approve sudo for ${d.runAs} on ${d.host}` : `Approve ${d.name} on ${d.host}`
}

export async function buildApproval(opts: {
  record: SecretRequestRecord
  pinned: PinnedVault
  secret: string
  sign: (message: Uint8Array) => Promise<string>
  now?: number
}): Promise<SecretApproval> {
  const { record, pinned, secret, sign } = opts
  if (!secret) throw new Error('Enter the secret first.')
  const requestHash = secretRequestHash(record.descriptor)
  const fields: SecretApprovalFields = {
    requestId: record.descriptor.id,
    requestHash,
    decision: 'approve',
    sealed: sealSecret(secret, pinned.vaultBoxPub, requestHash),
    signedAt: opts.now ?? Date.now(),
  }
  const signature = await sign(secretApprovalMessage(fields))
  return { v: 1, ...fields, approvalKeyId: pinned.approvalKeyId, signature }
}

/** Denying needs no Face ID and carries no signature: a relay could drop the request anyway. */
export function buildDenial(record: SecretRequestRecord, pinned: PinnedVault | null, now = Date.now()): SecretApproval {
  return {
    v: 1,
    requestId: record.descriptor.id,
    requestHash: record.hash,
    decision: 'deny',
    sealed: null,
    signedAt: now,
    approvalKeyId: pinned?.approvalKeyId ?? '',
    signature: '',
  }
}

// ── Pairing ───────────────────────────────────────────────────────────────────

export function isPairingOfferExpired(offer: VaultPairingOffer, now = Date.now()): boolean {
  return now >= offer.expiresAt
}

function macFields(offer: VaultPairingOffer, approvalPub: string) {
  return {
    pairingId: offer.pairingId,
    vaultSignPub: offer.vaultSignPub,
    vaultBoxPub: offer.vaultBoxPub,
    approvalPub,
  }
}

export function buildPairRequest(offer: VaultPairingOffer, approvalPub: string, deviceName: string): VaultPairRequest {
  return {
    v: 1,
    pairingId: offer.pairingId,
    approvalPub,
    deviceName,
    mac: vaultPairingMac(offer.secret, 'phone', macFields(offer, approvalPub)),
  }
}

/** True only if the reply proves the vault knew the one-time secret and registered this key. */
export function verifyPairResult(offer: VaultPairingOffer, approvalPub: string, result: VaultPairResult): boolean {
  if (typeof result?.mac !== 'string' || typeof result?.approvalKeyId !== 'string') return false
  const expected = vaultPairingMac(offer.secret, 'vault', macFields(offer, approvalPub))
  return timingSafeEqualHex(result.mac, expected) && result.approvalKeyId === computeApprovalKeyId(approvalPub)
}

export function pinnedVaultFromOffer(
  offer: VaultPairingOffer,
  approvalPub: string,
  approvalKeyTag: string,
  now = Date.now(),
): PinnedVault {
  return {
    vaultSignPub: offer.vaultSignPub,
    vaultBoxPub: offer.vaultBoxPub,
    vaultKeyId: computeVaultKeyId(offer.vaultSignPub),
    approvalKeyId: computeApprovalKeyId(approvalPub),
    approvalKeyTag,
    host: offer.host,
    pairedAt: now,
  }
}
