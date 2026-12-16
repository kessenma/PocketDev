import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'

export const devices = sqliteTable('devices', {
  id: text('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  name: text('name'),
  platform: text('platform'),
  createdAt: text('created_at').default(sql`(datetime('now'))`),
  lastSeenAt: text('last_seen_at').default(sql`(datetime('now'))`),
  apnsToken: text('apns_token'),
  apnsTokenUpdatedAt: text('apns_token_updated_at'),
  /**
   * Highest auth token version this device has used (see @pocketdev/shared/crypto auth-token).
   * Once it reaches 2 the agent rejects v1 (replayable) tokens for this device.
   */
  authVersion: integer('auth_version').notNull().default(1),
})
