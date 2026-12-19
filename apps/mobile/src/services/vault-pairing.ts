/**
 * Pair this phone with the vault on a server: create an approval key, register it with
 * the vault through the agent, and pin the vault's keys only once the vault's reply
 * proves it knew the one-time secret from the QR code. The agent relays both messages
 * but can't forge either.
 */
import type { VaultPairingOffer, VaultPairRequest, VaultPairResult } from '@pocketdev/shared/types'
import {
  approvalKeyTag,
  deleteApprovalKey,
  getApprovalKeyStatus,
  getOrCreateApprovalKey,
  type ApprovalKeyInfo,
  type ApprovalKeyStatus,
} from './approval-key'
import { getPinnedVault, removePinnedVault, savePinnedVault, type PinnedVault } from './storage'
import { buildPairRequest, isPairingOfferExpired, pinnedVaultFromOffer, verifyPairResult } from './secret-approval'

export class VaultPairingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VaultPairingError'
  }
}

export interface VaultPairingDeps {
  post: (request: VaultPairRequest) => Promise<VaultPairResult>
  getStatus?: () => Promise<ApprovalKeyStatus>
  getOrCreateKey?: (tag: string) => Promise<ApprovalKeyInfo>
  deleteKey?: (tag: string) => Promise<void>
  loadPinned?: (serverKey: string) => PinnedVault | null
  savePinned?: (serverKey: string, vault: PinnedVault) => void
  now?: () => number
}

export interface VaultPairingOutcome {
  pinned: PinnedVault
  secureEnclave: boolean
}

export async function pairPhoneWithVault(
  offer: VaultPairingOffer,
  serverKey: string,
  deviceName: string,
  deps: VaultPairingDeps,
): Promise<VaultPairingOutcome> {
  const now = deps.now ?? Date.now
  const getStatus = deps.getStatus ?? getApprovalKeyStatus
  const getOrCreateKey = deps.getOrCreateKey ?? getOrCreateApprovalKey
  const deleteKey = deps.deleteKey ?? deleteApprovalKey
  const loadPinned = deps.loadPinned ?? getPinnedVault
  const savePinned = deps.savePinned ?? savePinnedVault

  if (isPairingOfferExpired(offer, now())) {
    throw new VaultPairingError('This QR code has expired. Run the pair command again on the server.')
  }
  const status = await getStatus()
  if (status.biometry === 'none') {
    throw new VaultPairingError('Set up Face ID or Touch ID on this phone first. Approvals need it.')
  }

  // A fresh key per pairing, so a failed re-pair leaves the current pairing working.
  const tag = `${approvalKeyTag(serverKey)}.${offer.pairingId.slice(0, 12)}`
  const key = await getOrCreateKey(tag)

  let result: VaultPairResult
  try {
    result = await deps.post(buildPairRequest(offer, key.publicKey, deviceName))
  } catch (err) {
    await deleteKey(tag).catch(() => {})
    throw err
  }
  if (!verifyPairResult(offer, key.publicKey, result)) {
    await deleteKey(tag).catch(() => {})
    throw new VaultPairingError(
      "The vault's reply doesn't match the QR code, so this phone did not pair. Something between the phone and the vault may be interfering.",
    )
  }

  const previous = loadPinned(serverKey)
  const pinned = pinnedVaultFromOffer(offer, key.publicKey, tag, now())
  savePinned(serverKey, pinned)
  if (previous && previous.approvalKeyTag !== tag) {
    await deleteKey(previous.approvalKeyTag).catch(() => {})
  }
  return { pinned, secureEnclave: key.secureEnclave }
}

/** Forget the vault on this phone: the pinned keys and the approval key. */
export async function forgetVaultOnPhone(serverKey: string): Promise<void> {
  const pinned = getPinnedVault(serverKey)
  removePinnedVault(serverKey)
  if (pinned) await deleteApprovalKey(pinned.approvalKeyTag).catch(() => {})
}
