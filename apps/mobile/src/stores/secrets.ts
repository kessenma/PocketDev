import { create } from 'zustand'
import type {
  SecretApproval,
  SecretRequestRecord,
  SecretRequestStatus,
  SecretRequestedEvent,
  SecretResolvedEvent,
  VaultStatus,
} from '@pocketdev/shared/types'
import {
  fetchSecretRequest,
  fetchSecretRequests,
  fetchVaultStatus,
  postSecretResponse,
} from '../services/api'
import type { StoredServer } from '../services/storage'
import { useConnectionStore } from './connection'

/** Identity of a server for per-server phone data (vault trust, approval key). */
export function serverKeyFor(server: Pick<StoredServer, 'ip'>): string {
  return server.ip
}

function getServer() {
  return useConnectionStore.getState().server
}

type SecretsState = {
  requests: Map<string, SecretRequestRecord>
  vaultStatus: VaultStatus | null
  vaultStatusError: string | null
  loading: boolean

  fetchAll: () => Promise<void>
  fetchOne: (id: string) => Promise<SecretRequestRecord | null>
  fetchVaultStatus: () => Promise<void>
  handleRequested: (event: SecretRequestedEvent) => void
  handleResolved: (event: SecretResolvedEvent) => void
  respond: (approval: SecretApproval) => Promise<{ status: SecretRequestStatus; detail: string | null }>
  reset: () => void
}

function withRecord(map: Map<string, SecretRequestRecord>, record: SecretRequestRecord) {
  const next = new Map(map)
  next.set(record.descriptor.id, record)
  return next
}

export const useSecretsStore = create<SecretsState>((set, get) => ({
  requests: new Map(),
  vaultStatus: null,
  vaultStatusError: null,
  loading: false,

  fetchAll: async () => {
    const server = getServer()
    if (!server) return
    set({ loading: true })
    try {
      const list = await fetchSecretRequests(server.ip, server.port)
      set({ requests: new Map(list.map((r) => [r.descriptor.id, r])), loading: false })
    } catch {
      // An agent without the secrets routes (older version) answers 404: keep what we have.
      set({ loading: false })
    }
  },

  fetchOne: async (id) => {
    const server = getServer()
    if (!server) return null
    const record = await fetchSecretRequest(server.ip, server.port, id)
    set({ requests: withRecord(get().requests, record) })
    return record
  },

  fetchVaultStatus: async () => {
    const server = getServer()
    if (!server) return
    try {
      const vaultStatus = await fetchVaultStatus(server.ip, server.port)
      set({ vaultStatus, vaultStatusError: null })
    } catch (err) {
      set({ vaultStatus: null, vaultStatusError: err instanceof Error ? err.message : 'Vault status unavailable' })
    }
  },

  handleRequested: ({ request }) => {
    if (!request?.descriptor?.id) return
    set({ requests: withRecord(get().requests, request) })
  },

  handleResolved: ({ id, status, detail }) => {
    const existing = get().requests.get(id)
    if (!existing) return
    set({ requests: withRecord(get().requests, { ...existing, status, detail, resolvedAt: Date.now() }) })
  },

  respond: async (approval) => {
    const server = getServer()
    if (!server) throw new Error('Not connected to a server.')
    const result = await postSecretResponse(server.ip, server.port, approval)
    const existing = get().requests.get(approval.requestId)
    if (existing) {
      set({
        requests: withRecord(get().requests, {
          ...existing,
          status: result.status,
          detail: result.detail,
          resolvedAt: result.status === 'pending' ? null : Date.now(),
        }),
      })
    }
    return result
  },

  reset: () => set({ requests: new Map(), vaultStatus: null, vaultStatusError: null, loading: false }),
}))

/** Pending requests, newest first. */
export function selectPendingRequests(state: Pick<SecretsState, 'requests'>, now = Date.now()): SecretRequestRecord[] {
  return [...state.requests.values()]
    .filter((r) => r.status === 'pending' && r.descriptor.expiresAt > now)
    .sort((a, b) => b.descriptor.createdAt - a.descriptor.createdAt)
}
