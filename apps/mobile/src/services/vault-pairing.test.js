const { approvalKeyId, vaultPairingMac } = require('@pocketdev/shared/crypto')
const { p256 } = require('../../../../packages/shared/node_modules/@noble/curves/nist.js')
const { bytesToHex } = require('@pocketdev/shared/crypto')
const { pairPhoneWithVault, VaultPairingError } = require('./vault-pairing')

const NOW = 1_800_000_000_000

const offer = {
  v: 1,
  pairingId: 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8',
  secret: 'b2'.repeat(32),
  vaultSignPub: 'c3'.repeat(32),
  vaultBoxPub: 'd4'.repeat(32),
  host: 'mini',
  expiresAt: NOW + 300_000,
}

function phonePub() {
  return bytesToHex(p256.getPublicKey(p256.utils.randomSecretKey(), false))
}

function vaultReply(approvalPub, secret = offer.secret) {
  return {
    approvalKeyId: approvalKeyId(approvalPub),
    mac: vaultPairingMac(secret, 'vault', {
      pairingId: offer.pairingId,
      vaultSignPub: offer.vaultSignPub,
      vaultBoxPub: offer.vaultBoxPub,
      approvalPub,
    }),
  }
}

function makeDeps({ reply, previous = null, biometry = 'faceID', postError } = {}) {
  const pub = phonePub()
  const saved = new Map()
  const deps = {
    getStatus: jest.fn(async () => ({ secureEnclave: true, biometry })),
    getOrCreateKey: jest.fn(async () => ({ publicKey: pub, secureEnclave: true })),
    deleteKey: jest.fn(async () => {}),
    loadPinned: jest.fn(() => previous),
    savePinned: jest.fn((key, value) => saved.set(key, value)),
    post: jest.fn(async () => {
      if (postError) throw postError
      return reply ? reply(pub) : vaultReply(pub)
    }),
    now: () => NOW,
  }
  return { deps, pub, saved }
}

test('pins the vault after a valid reply and removes the previous approval key', async () => {
  const previous = { approvalKeyTag: 'run.pocketdev.approval.mini.old', vaultKeyId: 'old' }
  const { deps, pub, saved } = makeDeps({ previous })
  const outcome = await pairPhoneWithVault(offer, 'mini', 'iPhone', deps)

  const tag = 'run.pocketdev.approval.mini.a1b2c3d4e5f6'
  expect(deps.getOrCreateKey).toHaveBeenCalledWith(tag)
  expect(deps.post).toHaveBeenCalledWith(expect.objectContaining({ pairingId: offer.pairingId, approvalPub: pub, deviceName: 'iPhone' }))
  expect(outcome.secureEnclave).toBe(true)
  expect(saved.get('mini')).toMatchObject({
    vaultSignPub: offer.vaultSignPub,
    vaultBoxPub: offer.vaultBoxPub,
    approvalKeyId: approvalKeyId(pub),
    approvalKeyTag: tag,
    host: 'mini',
  })
  expect(deps.deleteKey).toHaveBeenCalledWith(previous.approvalKeyTag)
  expect(deps.deleteKey).not.toHaveBeenCalledWith(tag)
})

test('a reply with a bad vault MAC pins nothing and deletes the new key', async () => {
  const { deps } = makeDeps({ reply: (pub) => vaultReply(pub, 'e5'.repeat(32)) })
  await expect(pairPhoneWithVault(offer, 'mini', 'iPhone', deps)).rejects.toBeInstanceOf(VaultPairingError)
  expect(deps.savePinned).not.toHaveBeenCalled()
  expect(deps.deleteKey).toHaveBeenCalledWith('run.pocketdev.approval.mini.a1b2c3d4e5f6')
})

test('a reply that registered a different key pins nothing', async () => {
  const { deps } = makeDeps({ reply: (pub) => ({ ...vaultReply(pub), approvalKeyId: approvalKeyId(phonePub()) }) })
  await expect(pairPhoneWithVault(offer, 'mini', 'iPhone', deps)).rejects.toBeInstanceOf(VaultPairingError)
  expect(deps.savePinned).not.toHaveBeenCalled()
})

test('a failed request deletes the new key and keeps the old pairing', async () => {
  const previous = { approvalKeyTag: 'old-tag' }
  const { deps } = makeDeps({ previous, postError: new Error('Pairing code expired') })
  await expect(pairPhoneWithVault(offer, 'mini', 'iPhone', deps)).rejects.toThrow('Pairing code expired')
  expect(deps.savePinned).not.toHaveBeenCalled()
  expect(deps.deleteKey).not.toHaveBeenCalledWith('old-tag')
})

test('an expired QR code is refused before any key is made', async () => {
  const { deps } = makeDeps()
  await expect(pairPhoneWithVault({ ...offer, expiresAt: NOW - 1 }, 'mini', 'iPhone', deps)).rejects.toThrow(/expired/)
  expect(deps.getOrCreateKey).not.toHaveBeenCalled()
})

test('without Face ID or Touch ID set up, pairing is refused', async () => {
  const { deps } = makeDeps({ biometry: 'none' })
  await expect(pairPhoneWithVault(offer, 'mini', 'iPhone', deps)).rejects.toThrow(/Face ID/)
  expect(deps.getOrCreateKey).not.toHaveBeenCalled()
})
