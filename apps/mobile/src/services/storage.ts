import { createMMKV, type MMKV } from 'react-native-mmkv'
import type { FileNode } from '../components/files/model'

let storage: MMKV

function getStorage(): MMKV {
  if (!storage) {
    storage = createMMKV({ id: 'pocketdev' })
  }
  return storage
}

const KEYS = {
  PRIVATE_KEY: 'device.privateKey',
  PUBLIC_KEY: 'device.publicKey',
  DEVICE_ID: 'device.id',
  SERVER_IP: 'server.ip',
  SERVER_PORT: 'server.port',
  SERVER_ID: 'server.id',
  SERVER_SECURE: 'server.secure',
  SERVER_LOCKED: 'server.locked',
  SERVER_AUTH_VERSION: 'server.authVersion',
  RECENT_PROMPTS: 'recent.prompts',
  NEW_TASK_DRAFT: 'newTask.draft',
  WORKSPACE_NAV_EXPANDED: 'workspace.navExpanded',
  FILE_DIRECTORY_CACHE_PREFIX: 'files.directoryCache',
  ONDEVICE_AI_MODEL_STATUS: 'ondeviceai.modelStatus',
  ONDEVICE_AI_DOWNLOADED_AT: 'ondeviceai.downloadedAt',
  ONDEVICE_AI_INDEX_CACHE_PREFIX: 'ondeviceai.indexCache',
  LEGACY_PREREQUISITES_REPORT: 'setup.prerequisitesReport',
  PUSH_NOTIFICATIONS_ENABLED: 'push.notificationsEnabled',
  VAULT_TRUST_PREFIX: 'vault.trust',
} as const

// --- Push notifications ---

export function getPushNotificationsEnabled(): boolean {
  return getStorage().getBoolean(KEYS.PUSH_NOTIFICATIONS_ENABLED) ?? false
}

export function setPushNotificationsEnabled(enabled: boolean) {
  getStorage().set(KEYS.PUSH_NOTIFICATIONS_ENABLED, enabled)
}

// --- Secret vault trust (per server) ---
// The vault's public keys, pinned when the phone paired with it by scanning its QR code.
// Public data, so MMKV is fine; the approval private key lives in the Secure Enclave.
// Kept across unpairing from the agent: the vault pairing is separate from the agent's.

export interface PinnedVault {
  /** Vault Ed25519 key that signs requests. */
  vaultSignPub: string
  /** Vault X25519 key that secrets are sealed to. */
  vaultBoxPub: string
  vaultKeyId: string
  /** Fingerprint of this phone's approval key, as the vault registered it. */
  approvalKeyId: string
  /** Keychain tag of this phone's approval key. */
  approvalKeyTag: string
  /** Vault host name from the QR code. */
  host: string
  pairedAt: number
}

function vaultTrustKey(serverKey: string): string {
  return `${KEYS.VAULT_TRUST_PREFIX}.${serverKey}`
}

export function getPinnedVault(serverKey: string): PinnedVault | null {
  const raw = getStorage().getString(vaultTrustKey(serverKey))
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as PinnedVault
    return typeof v.vaultSignPub === 'string' && typeof v.vaultBoxPub === 'string' ? v : null
  } catch {
    return null
  }
}

export function savePinnedVault(serverKey: string, vault: PinnedVault) {
  getStorage().set(vaultTrustKey(serverKey), JSON.stringify(vault))
}

export function removePinnedVault(serverKey: string) {
  getStorage().remove(vaultTrustKey(serverKey))
}

// --- Legacy keypair ---
// The device key now lives in the Keychain (services/device-key.ts). Older versions kept it
// here; these two functions exist only to move it out once and erase it.

export function readLegacyKeypair(): {
  publicKey: Uint8Array
  privateKey: Uint8Array
} | null {
  const pub = getStorage().getString(KEYS.PUBLIC_KEY)
  const priv = getStorage().getString(KEYS.PRIVATE_KEY)
  if (!pub || !priv) return null
  return {
    publicKey: hexToBytes(pub),
    privateKey: hexToBytes(priv),
  }
}

export function removeLegacyKeypair() {
  const mmkv = getStorage()
  if (!mmkv.contains(KEYS.PRIVATE_KEY) && !mmkv.contains(KEYS.PUBLIC_KEY)) return
  mmkv.remove(KEYS.PUBLIC_KEY)
  mmkv.remove(KEYS.PRIVATE_KEY)
  // MMKV appends; a removed value stays in the file until it is rewritten.
  mmkv.trim()
}

// --- Server ---

export interface StoredServer {
  ip: string
  port: number
  deviceId: string
  secure: boolean
}

export function saveServer(ip: string, port: number, deviceId: string, secure = false) {
  getStorage().set(KEYS.SERVER_IP, ip)
  getStorage().set(KEYS.SERVER_PORT, port)
  getStorage().set(KEYS.DEVICE_ID, deviceId)
  getStorage().set(KEYS.SERVER_ID, deviceId)
  getStorage().set(KEYS.SERVER_SECURE, secure ? 'true' : 'false')
}

export function getServer(): StoredServer | null {
  const ip = getStorage().getString(KEYS.SERVER_IP)
  const port = getStorage().getNumber(KEYS.SERVER_PORT)
  const deviceId = getStorage().getString(KEYS.DEVICE_ID) ?? getStorage().getString(KEYS.SERVER_ID)
  if (!ip || port === undefined || !deviceId) return null
  const secure = getStorage().getString(KEYS.SERVER_SECURE) === 'true'
  return { ip, port, deviceId, secure }
}

export function clearServer() {
  getStorage().remove(KEYS.SERVER_IP)
  getStorage().remove(KEYS.SERVER_PORT)
  getStorage().remove(KEYS.DEVICE_ID)
  getStorage().remove(KEYS.SERVER_ID)
  getStorage().remove(KEYS.SERVER_SECURE)
  getStorage().remove(KEYS.SERVER_LOCKED)
  getStorage().remove(KEYS.SERVER_AUTH_VERSION)
}

// --- Auth header version the paired agent accepts (last seen in its /health) ---

export function getServerAuthVersion(): 1 | 2 | null {
  const v = getStorage().getNumber(KEYS.SERVER_AUTH_VERSION)
  return v === 1 || v === 2 ? v : null
}

export function setServerAuthVersion(version: 1 | 2) {
  getStorage().set(KEYS.SERVER_AUTH_VERSION, version)
}

// --- Server lock state ---

export function getServerLocked(): boolean {
  return getStorage().getBoolean(KEYS.SERVER_LOCKED) ?? false
}

export function setServerLocked(locked: boolean) {
  if (locked) getStorage().set(KEYS.SERVER_LOCKED, true)
  else getStorage().remove(KEYS.SERVER_LOCKED)
}

// --- Recent Prompts ---

const MAX_RECENT_PROMPTS = 10

export interface RecentPrompt {
  prompt: string
  agentType: string
}

export function getRecentPrompts(): RecentPrompt[] {
  const raw = getStorage().getString(KEYS.RECENT_PROMPTS)
  if (!raw) return []
  const parsed = JSON.parse(raw) as Array<string | RecentPrompt>
  // migrate legacy string entries
  return parsed.map((entry) =>
    typeof entry === 'string' ? { prompt: entry, agentType: 'claude' } : entry,
  )
}

export function addRecentPrompt(prompt: string, agentType: string) {
  const existing = getRecentPrompts().filter((p) => p.prompt !== prompt)
  const updated = [{ prompt, agentType }, ...existing].slice(0, MAX_RECENT_PROMPTS)
  getStorage().set(KEYS.RECENT_PROMPTS, JSON.stringify(updated))
}

// --- New Task Draft ---

export interface StoredNewTaskDraft {
  prompt: string
  selectedProviderId: string
  selectedModelId: string
  selectedTaskMode: 'default' | 'plan'
  lastActionMessage: string
}

export function getNewTaskDraft(): StoredNewTaskDraft | null {
  const raw = getStorage().getString(KEYS.NEW_TASK_DRAFT)
  if (!raw) return null

  try {
    const parsed = JSON.parse(raw) as Partial<StoredNewTaskDraft>
    if (
      typeof parsed.prompt !== 'string' ||
      typeof parsed.selectedProviderId !== 'string' ||
      typeof parsed.selectedModelId !== 'string' ||
      typeof parsed.lastActionMessage !== 'string'
    ) {
      return null
    }

    return {
      prompt: parsed.prompt,
      selectedProviderId: parsed.selectedProviderId,
      selectedModelId: parsed.selectedModelId,
      selectedTaskMode: parsed.selectedTaskMode === 'plan' ? 'plan' : 'default',
      lastActionMessage: parsed.lastActionMessage,
    }
  } catch {
    return null
  }
}

export function saveNewTaskDraft(draft: StoredNewTaskDraft) {
  getStorage().set(KEYS.NEW_TASK_DRAFT, JSON.stringify(draft))
}

// --- Workspace UI ---

export function getWorkspaceNavExpanded(): boolean {
  return getStorage().getBoolean(KEYS.WORKSPACE_NAV_EXPANDED) ?? true
}

export function setWorkspaceNavExpanded(expanded: boolean) {
  getStorage().set(KEYS.WORKSPACE_NAV_EXPANDED, expanded)
}

// --- Files Directory Cache ---

type StoredDirectorySnapshot = {
  base: string
  path: string
  entries: FileNode[]
  cachedAt: number
}

export function getCachedDirectorySnapshot(
  serverId: string,
  path: string,
): StoredDirectorySnapshot | null {
  const raw = getStorage().getString(getDirectoryCacheKey(serverId, path))
  if (!raw) return null

  try {
    const parsed = JSON.parse(raw) as Partial<StoredDirectorySnapshot>
    if (
      typeof parsed.base !== 'string' ||
      typeof parsed.path !== 'string' ||
      typeof parsed.cachedAt !== 'number' ||
      !Array.isArray(parsed.entries)
    ) {
      return null
    }

    return {
      base: parsed.base,
      path: parsed.path,
      entries: parsed.entries as FileNode[],
      cachedAt: parsed.cachedAt,
    }
  } catch {
    return null
  }
}

export function saveCachedDirectorySnapshot(
  serverId: string,
  snapshot: Omit<StoredDirectorySnapshot, 'cachedAt'>,
) {
  const value: StoredDirectorySnapshot = {
    ...snapshot,
    cachedAt: Date.now(),
  }
  getStorage().set(getDirectoryCacheKey(serverId, snapshot.path), JSON.stringify(value))
}

// --- On-Device AI ---

export type OnDeviceAIModelStatus = 'not_downloaded' | 'downloaded'

export function getOnDeviceAIModelStatus(): OnDeviceAIModelStatus {
  const raw = getStorage().getString(KEYS.ONDEVICE_AI_MODEL_STATUS)
  return raw === 'downloaded' ? 'downloaded' : 'not_downloaded'
}

export function setOnDeviceAIModelStatus(status: OnDeviceAIModelStatus) {
  getStorage().set(KEYS.ONDEVICE_AI_MODEL_STATUS, status)
  if (status === 'downloaded') {
    getStorage().set(KEYS.ONDEVICE_AI_DOWNLOADED_AT, Date.now())
  }
}

export interface CachedFileIndex {
  rootPath: string
  paths: string[]
  enrichedTexts: string[]
  vectors: number[][]
  builtAt: number
}

const INDEX_CACHE_TTL = 10 * 60 * 1000 // 10 minutes

export function getCachedFileIndex(rootPath: string): CachedFileIndex | null {
  const key = `${KEYS.ONDEVICE_AI_INDEX_CACHE_PREFIX}:${rootPath}`
  const raw = getStorage().getString(key)
  if (!raw) return null

  try {
    const parsed = JSON.parse(raw) as CachedFileIndex
    if (Date.now() - parsed.builtAt > INDEX_CACHE_TTL) return null
    if (!Array.isArray(parsed.paths) || !Array.isArray(parsed.vectors)) return null
    return parsed
  } catch {
    return null
  }
}

export function saveCachedFileIndex(index: CachedFileIndex) {
  const key = `${KEYS.ONDEVICE_AI_INDEX_CACHE_PREFIX}:${index.rootPath}`
  getStorage().set(key, JSON.stringify(index))
}

// --- Prerequisites Report ---

export function getLegacyPrerequisitesReport(): unknown | null {
  const raw = getStorage().getString(KEYS.LEGACY_PREREQUISITES_REPORT)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function clearLegacyPrerequisitesReport() {
  getStorage().remove(KEYS.LEGACY_PREREQUISITES_REPORT)
}

// --- Clear All ---

/** Clears app data. The device key is in the Keychain: erase it with deleteDeviceKeypair(). */
export function clearAll() {
  removeLegacyKeypair()
  clearServer()
  getStorage().remove(KEYS.RECENT_PROMPTS)
  getStorage().remove(KEYS.NEW_TASK_DRAFT)
  getStorage().remove(KEYS.LEGACY_PREREQUISITES_REPORT)
}

// --- Helpers ---

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16)
  }
  return bytes
}

export function clearCachedDirectorySnapshots(serverId: string) {
  const prefix = `${KEYS.FILE_DIRECTORY_CACHE_PREFIX}:${serverId}:`
  const keys = getStorage().getAllKeys().filter((k) => k.startsWith(prefix))
  for (const key of keys) {
    getStorage().remove(key)
  }
}

function getDirectoryCacheKey(serverId: string, path: string): string {
  return `${KEYS.FILE_DIRECTORY_CACHE_PREFIX}:${serverId}:${path}`
}
