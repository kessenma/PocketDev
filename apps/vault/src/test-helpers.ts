import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { p256 } from '@noble/curves/nist.js'
import {
  approvalKeyId,
  bytesToHex,
  sealSecret,
  secretApprovalMessage,
  vaultPairingMac,
  type SecretApprovalFields,
} from '@pocketdev/shared/crypto'
import type { SecretApproval, SignedSecretRequest, VaultPairingOffer, VaultPairRequest } from '@pocketdev/shared/types'
import { loadConfig, type VaultConfig } from './config.ts'

/** A vault config rooted in a fresh temp dir, running commands as the current user. */
export function tempConfig(overrides: Partial<VaultConfig> = {}): { cfg: VaultConfig; cleanup: () => void } {
  // Unix socket paths are limited to ~104 bytes, so keep the dir short.
  const root = mkdtempSync(join(process.env.POCKETDEV_VAULT_TEST_TMP ?? tmpdir(), 'pdv-'))
  const cfg = { ...loadConfig({ POCKETDEV_VAULT_ROOT: root, POCKETDEV_VAULT_HOST: 'test-host' }), ...overrides }
  return { cfg, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** Stands in for the phone's Secure Enclave key: P-256, DER signatures over the raw message. */
export function fakePhone(deviceName = 'Test iPhone') {
  const sk = p256.utils.randomSecretKey()
  const publicKey = bytesToHex(p256.getPublicKey(sk, false))
  const keyId = approvalKeyId(publicKey)

  const sign = (fields: SecretApprovalFields): SecretApproval => ({
    v: 1,
    ...fields,
    approvalKeyId: keyId,
    signature: bytesToHex(p256.sign(secretApprovalMessage(fields), sk, { format: 'der' })),
  })

  return {
    publicKey,
    keyId,
    pairRequest(offer: VaultPairingOffer): VaultPairRequest {
      return {
        v: 1,
        pairingId: offer.pairingId,
        approvalPub: publicKey,
        deviceName,
        mac: vaultPairingMac(offer.secret, 'phone', {
          pairingId: offer.pairingId,
          vaultSignPub: offer.vaultSignPub,
          vaultBoxPub: offer.vaultBoxPub,
          approvalPub: publicKey,
        }),
      }
    },
    approve(req: SignedSecretRequest, secret: string, vaultBoxPub: string, signedAt = Date.now()): SecretApproval {
      return sign({
        requestId: req.descriptor.id,
        requestHash: req.hash,
        decision: 'approve',
        sealed: sealSecret(secret, vaultBoxPub, req.hash),
        signedAt,
      })
    },
    deny(req: SignedSecretRequest, signed = true): SecretApproval {
      const fields: SecretApprovalFields = {
        requestId: req.descriptor.id,
        requestHash: req.hash,
        decision: 'deny',
        sealed: null,
        signedAt: Date.now(),
      }
      return signed ? sign(fields) : { v: 1, ...fields, approvalKeyId: keyId, signature: '' }
    },
  }
}
