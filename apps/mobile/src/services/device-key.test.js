const mockKeychainItems = new Map()
const mockKeychain = {
  failWrites: false,
  setCalls: [],
}

jest.mock('react-native-keychain', () => ({
  ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AccessibleAfterFirstUnlockThisDeviceOnly' },
  setGenericPassword: jest.fn(async (username, password, options) => {
    mockKeychain.setCalls.push({ username, options })
    if (mockKeychain.failWrites) return false
    mockKeychainItems.set(options.service, { username, password, service: options.service })
    return { service: options.service, storage: 'keychain' }
  }),
  getGenericPassword: jest.fn(async ({ service }) => mockKeychainItems.get(service) ?? false),
  resetGenericPassword: jest.fn(async ({ service }) => mockKeychainItems.delete(service)),
}))

const mockLegacy = { value: null, removed: 0 }
jest.mock('./storage', () => ({
  readLegacyKeypair: jest.fn(() => mockLegacy.value),
  removeLegacyKeypair: jest.fn(() => {
    mockLegacy.removed++
    mockLegacy.value = null
  }),
}))

const Keychain = require('react-native-keychain')
const { bytesToHex, generateKeypair } = require('@pocketdev/shared/crypto')
const {
  loadDeviceKeypair,
  saveDeviceKeypair,
  deleteDeviceKeypair,
  _resetDeviceKeyCache,
} = require('./device-key')

const SERVICE = 'run.pocketdev.device-key'
const hex = (kp) => kp && bytesToHex(kp.publicKey)

beforeEach(() => {
  mockKeychainItems.clear()
  mockKeychain.failWrites = false
  mockKeychain.setCalls = []
  mockLegacy.value = null
  mockLegacy.removed = 0
  jest.clearAllMocks()
  _resetDeviceKeyCache()
})

describe('device key storage', () => {
  it('moves a key from MMKV (older versions) into the Keychain and erases the MMKV copy', async () => {
    const legacy = generateKeypair()
    mockLegacy.value = legacy

    const loaded = await loadDeviceKeypair()

    expect(hex(loaded)).toBe(hex(legacy))
    expect(mockKeychainItems.get(SERVICE).username).toBe(hex(legacy))
    expect(mockKeychainItems.get(SERVICE).password).toBe(bytesToHex(legacy.privateKey))
    expect(mockLegacy.removed).toBe(1)
    expect(mockLegacy.value).toBeNull()
  })

  it('stores the key this-device-only, readable after first unlock', async () => {
    await saveDeviceKeypair(generateKeypair())
    expect(mockKeychain.setCalls[0].options).toEqual({
      service: SERVICE,
      accessible: 'AccessibleAfterFirstUnlockThisDeviceOnly',
    })
  })

  it('keeps the MMKV copy if the Keychain write fails, and retries next launch', async () => {
    const legacy = generateKeypair()
    mockLegacy.value = legacy
    mockKeychain.failWrites = true

    expect(hex(await loadDeviceKeypair())).toBe(hex(legacy))
    expect(mockLegacy.removed).toBe(0)

    // Next launch, Keychain works again.
    _resetDeviceKeyCache()
    mockKeychain.failWrites = false
    expect(hex(await loadDeviceKeypair())).toBe(hex(legacy))
    expect(mockLegacy.removed).toBe(1)
  })

  it('prefers the Keychain key and erases a leftover MMKV copy', async () => {
    const current = generateKeypair()
    await saveDeviceKeypair(current)
    _resetDeviceKeyCache()
    mockLegacy.value = generateKeypair()

    expect(hex(await loadDeviceKeypair())).toBe(hex(current))
    expect(mockLegacy.value).toBeNull()
  })

  it('reads the Keychain once for concurrent loads, then serves from memory', async () => {
    await saveDeviceKeypair(generateKeypair())
    _resetDeviceKeyCache()
    Keychain.getGenericPassword.mockClear()

    const [a, b, c] = await Promise.all([loadDeviceKeypair(), loadDeviceKeypair(), loadDeviceKeypair()])
    await loadDeviceKeypair()

    expect(hex(a)).toBe(hex(b))
    expect(hex(b)).toBe(hex(c))
    expect(Keychain.getGenericPassword).toHaveBeenCalledTimes(1)
  })

  it('returns null when the phone has never been paired', async () => {
    expect(await loadDeviceKeypair()).toBeNull()
  })

  it('a save during an in-flight load wins', async () => {
    mockLegacy.value = generateKeypair()
    const load = loadDeviceKeypair()
    const fresh = generateKeypair()
    await saveDeviceKeypair(fresh)
    await load
    expect(hex(await loadDeviceKeypair())).toBe(hex(fresh))
  })

  it('deleteDeviceKeypair(pub) only erases the key it was asked to', async () => {
    const first = generateKeypair()
    await saveDeviceKeypair(first)
    const second = generateKeypair()
    await saveDeviceKeypair(second) // re-paired before the old unpair finished

    await deleteDeviceKeypair(hex(first))
    expect(hex(await loadDeviceKeypair())).toBe(hex(second))

    await deleteDeviceKeypair(hex(second))
    expect(await loadDeviceKeypair()).toBeNull()
    expect(mockKeychainItems.has(SERVICE)).toBe(false)
  })
})
