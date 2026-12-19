import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

// Secret requests relayed between the vault and the phone (see docs/secrets/STATUS.md).
// The agent only relays: rows hold the vault-signed descriptor and the outcome,
// never a secret.
export const secretRequests = sqliteTable('secret_requests', {
  id: text('id').primaryKey(),
  descriptorJson: text('descriptor_json').notNull(),
  hash: text('hash').notNull(),
  vaultSignature: text('vault_signature').notNull(),
  status: text('status').notNull(), // SecretRequestStatus
  detail: text('detail'),
  createdAt: integer('created_at').notNull(), // unix ms, from the descriptor
  expiresAt: integer('expires_at').notNull(), // unix ms
  resolvedAt: integer('resolved_at'), // unix ms
  pushedAt: integer('pushed_at'), // unix ms
}, (table) => [
  index('idx_secret_requests_status').on(table.status),
])
