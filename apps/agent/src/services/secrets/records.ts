import type {
  SecretRequestDescriptor,
  SecretRequestRecord,
  SecretRequestStatus,
  SignedSecretRequest,
} from '@pocketdev/shared/types'
import type { SecretRequestRow } from '../../db/index.ts'

export function rowToRecord(row: SecretRequestRow): SecretRequestRecord {
  return {
    descriptor: JSON.parse(row.descriptorJson) as SecretRequestDescriptor,
    hash: row.hash,
    vaultSignature: row.vaultSignature,
    status: row.status as SecretRequestStatus,
    resolvedAt: row.resolvedAt ?? null,
    detail: row.detail ?? null,
  }
}

export function signedToRow(req: SignedSecretRequest): SecretRequestRow {
  return {
    id: req.descriptor.id,
    descriptorJson: JSON.stringify(req.descriptor),
    hash: req.hash,
    vaultSignature: req.vaultSignature,
    status: 'pending',
    detail: null,
    createdAt: req.descriptor.createdAt,
    expiresAt: req.descriptor.expiresAt,
    resolvedAt: null,
    pushedAt: null,
  }
}
