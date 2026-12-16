/**
 * The device's Ed25519 key, which signs every request to the paired agent (and so opens a
 * terminal on it). Kept in the iOS Keychain / Android Keystore-backed storage, never in MMKV.
 *
 * - THIS_DEVICE_ONLY: excluded from backups and never migrates to another phone.
 * - AFTER_FIRST_UNLOCK: readable in the background (push handling, reconnects) once the
 *   phone has been unlocked after boot.
 *
 * Versions before this stored the key as hex in MMKV (unencrypted app storage). On first
 * load the key is moved into the Keychain and erased from MMKV.
 */
import * as Keychain from 'react-native-keychain'
import { bytesToHex, generateKeypair, hexToBytes, type Keypair } from '@pocketdev/shared/crypto'
import { readLegacyKeypair, removeLegacyKeypair } from './storage'

const SERVICE = 'run.pocketdev.device-key'
const OPTIONS = {
  service: SERVICE,
  accessible: Keychain.ACCESSIBLE.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
}

let cache: Keypair | null | undefined // undefined: not loaded yet
let loading: Promise<Keypair | null> | null = null

// Every Keychain read-modify-write runs one at a time, so a migration still in flight
// can't overwrite a key a new pairing has just saved (or the reverse).
let queue: Promise<unknown> = Promise.resolve()
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn)
  queue = run.catch(() => {})
  return run
}

async function writeKeychain(kp: Keypair): Promise<void> {
  const pub = bytesToHex(kp.publicKey)
  const ok = await Keychain.setGenericPassword(pub, bytesToHex(kp.privateKey), OPTIONS)
  if (!ok) throw new Error('Could not save the device key to the Keychain')
  const back = await Keychain.getGenericPassword({ service: SERVICE })
  if (!back || back.username !== pub) throw new Error('Device key did not read back from the Keychain')
}

async function readOrMigrate(): Promise<Keypair | null> {
  const creds = await Keychain.getGenericPassword({ service: SERVICE })
  if (creds) {
    // A key from an older version may still be in MMKV next to it (e.g. an earlier
    // migration stopped before the erase): erase it now.
    removeLegacyKeypair()
    return { publicKey: hexToBytes(creds.username), privateKey: hexToBytes(creds.password) }
  }

  const legacy = readLegacyKeypair()
  if (!legacy) return null
  try {
    await writeKeychain(legacy)
    removeLegacyKeypair()
  } catch (e) {
    // Keep using the MMKV copy this session and try the move again next launch.
    console.warn('[device-key] Moving the key to the Keychain failed:', e)
  }
  return legacy
}

/** The stored device keypair, or null if this phone isn't paired. Cached in memory after the first read. */
export function loadDeviceKeypair(): Promise<Keypair | null> {
  if (cache !== undefined) return Promise.resolve(cache)
  if (!loading) {
    loading = serialized(async () => {
      if (cache !== undefined) return cache // a save or delete got there first
      cache = await readOrMigrate()
      return cache
    }).finally(() => {
      loading = null
    })
  }
  return loading
}

/** A new keypair, not stored yet: pairing stores it with saveDeviceKeypair() once the agent accepts it. */
export function newDeviceKeypair(): Keypair {
  return generateKeypair()
}

export function saveDeviceKeypair(kp: Keypair): Promise<void> {
  return serialized(async () => {
    await writeKeychain(kp)
    removeLegacyKeypair()
    cache = kp
  })
}

/**
 * Erase the device key. With `onlyIfPublicKeyHex`, only when the stored key is that one,
 * so a slow unpair can't erase the key of a server paired since.
 */
export function deleteDeviceKeypair(onlyIfPublicKeyHex?: string): Promise<void> {
  return serialized(async () => {
    if (onlyIfPublicKeyHex) {
      const current = cache !== undefined ? cache : await readOrMigrate()
      if (cache === undefined) cache = current
      if (!current || bytesToHex(current.publicKey) !== onlyIfPublicKeyHex) return
    }
    cache = null
    removeLegacyKeypair()
    await Keychain.resetGenericPassword({ service: SERVICE })
  })
}

/** Test hook. */
export function _resetDeviceKeyCache() {
  cache = undefined
  loading = null
  queue = Promise.resolve()
}
