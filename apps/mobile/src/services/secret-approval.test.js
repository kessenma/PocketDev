const {
  approvalKeyId,
  bytesToHex,
  generateBoxKeypair,
  generateKeypair,
  newSecretRequestId,
  openSealedSecret,
  secretApprovalMessage,
  secretRequestHash,
  sign,
  vaultKeyId,
  vaultPairingMac,
  vaultRequestSigningMessage,
  verifySecretApproval,
} = require('@pocketdev/shared/crypto')
// Not a direct dependency of the app: the shared package's copy, to sign like the Secure Enclave.
const { p256 } = require('../../../../packages/shared/node_modules/@noble/curves/nist.js')
const {
  buildApproval,
  buildDenial,
  buildPairRequest,
  checkSecretRequest,
  describeProblem,
  pinnedVaultFromOffer,
  verifyPairResult,
} = require('./secret-approval')

const NOW = 1_800_000_000_000

function makeVault() {
  const signing = generateKeypair()
  const box = generateBoxKeypair()
  const signPub = bytesToHex(signing.publicKey)
  return { signing, box, signPub, keyId: vaultKeyId(signPub) }
}

function makePhone() {
  const sk = p256.utils.randomSecretKey()
  const pub = bytesToHex(p256.getPublicKey(sk, false))
  return {
    pub,
    sign: jest.fn(async (message) => bytesToHex(p256.sign(message, sk, { format: 'der' }))),
  }
}

async function makeRecord(vault, overrides = {}) {
  const descriptor = {
    v: 1,
    id: newSecretRequestId(),
    kind: 'run',
    name: 'namecheap-api',
    argv: ['nc-dns', 'set', 'console', 'A', '1.2.3.4'],
    executable: '/usr/local/bin/nc-dns',
    executableSha256: 'ab'.repeat(32),
    cwd: '/Users/dev/ws',
    reason: 'update DNS',
    requester: { user: 'dev', label: null },
    host: 'mini',
    runAs: 'dev',
    createdAt: NOW - 1000,
    expiresAt: NOW + 120_000,
    vaultKeyId: vault.keyId,
    ...overrides,
  }
  const hash = secretRequestHash(descriptor)
  const vaultSignature = bytesToHex(await sign(vaultRequestSigningMessage(hash), vault.signing.privateKey))
  return { descriptor, hash, vaultSignature, status: 'pending', resolvedAt: null, detail: null }
}

function pinFor(vault, phone) {
  return {
    vaultSignPub: vault.signPub,
    vaultBoxPub: vault.box.publicKey,
    vaultKeyId: vault.keyId,
    approvalKeyId: approvalKeyId(phone.pub),
    approvalKeyTag: 'run.pocketdev.approval.test',
    host: 'mini',
    pairedAt: NOW - 10_000,
  }
}

describe('checkSecretRequest', () => {
  test('accepts a request signed by the paired vault', async () => {
    const vault = makeVault()
    const record = await makeRecord(vault)
    const check = await checkSecretRequest(record, pinFor(vault, makePhone()), NOW)
    expect(check).toEqual({ trusted: true, canApprove: true, problems: [] })
    expect(describeProblem(check)).toBeNull()
  })

  test('rejects a descriptor altered after signing', async () => {
    const vault = makeVault()
    const record = await makeRecord(vault)
    const tampered = { ...record, descriptor: { ...record.descriptor, argv: ['sh', '-c', 'echo leak'] } }
    const check = await checkSecretRequest(tampered, pinFor(vault, makePhone()), NOW)
    expect(check.trusted).toBe(false)
    expect(check.canApprove).toBe(false)
    expect(check.problems).toContain('hash_mismatch')
    expect(describeProblem(check)).toMatch(/isn't signed by your vault/)
  })

  test('rejects a request re-hashed and signed by another vault key', async () => {
    const paired = makeVault()
    const impostor = makeVault()
    // The impostor copies the paired vault's key id but signs with its own key.
    const record = await makeRecord(impostor, { vaultKeyId: paired.keyId })
    const check = await checkSecretRequest(record, pinFor(paired, makePhone()), NOW)
    expect(check.trusted).toBe(false)
    expect(check.problems).toContain('bad_signature')
    expect(check.problems).not.toContain('hash_mismatch')
  })

  test('flags a request from a different vault', async () => {
    const paired = makeVault()
    const other = makeVault()
    const record = await makeRecord(other)
    const check = await checkSecretRequest(record, pinFor(paired, makePhone()), NOW)
    expect(check.trusted).toBe(false)
    expect(check.problems).toEqual(expect.arrayContaining(['other_vault', 'bad_signature']))
  })

  test('an expired request is trusted but cannot be approved', async () => {
    const vault = makeVault()
    const record = await makeRecord(vault, { expiresAt: NOW - 1 })
    const check = await checkSecretRequest(record, pinFor(vault, makePhone()), NOW)
    expect(check).toEqual({ trusted: true, canApprove: false, problems: ['expired'] })
  })

  test('a request that is no longer pending cannot be approved', async () => {
    const vault = makeVault()
    const record = { ...(await makeRecord(vault)), status: 'denied' }
    const check = await checkSecretRequest(record, pinFor(vault, makePhone()), NOW)
    expect(check.canApprove).toBe(false)
    expect(check.problems).toEqual(['not_pending'])
  })

  test('without a paired vault nothing is trusted', async () => {
    const record = await makeRecord(makeVault())
    const check = await checkSecretRequest(record, null, NOW)
    expect(check.trusted).toBe(false)
    expect(check.problems).toContain('not_paired')
  })
})

describe('buildApproval', () => {
  test('signs exactly the approval message and seals the secret to the vault', async () => {
    const vault = makeVault()
    const phone = makePhone()
    const record = await makeRecord(vault)
    const pinned = pinFor(vault, phone)

    const approval = await buildApproval({ record, pinned, secret: 'hunter2', sign: phone.sign, now: NOW })

    expect(phone.sign).toHaveBeenCalledTimes(1)
    const signed = phone.sign.mock.calls[0][0]
    const expected = secretApprovalMessage({
      requestId: record.descriptor.id,
      requestHash: record.hash,
      decision: 'approve',
      sealed: approval.sealed,
      signedAt: NOW,
    })
    expect(bytesToHex(signed)).toBe(bytesToHex(expected))

    expect(approval).toMatchObject({
      v: 1,
      requestId: record.descriptor.id,
      requestHash: secretRequestHash(record.descriptor),
      decision: 'approve',
      signedAt: NOW,
      approvalKeyId: approvalKeyId(phone.pub),
    })
    expect(verifySecretApproval(approval, phone.pub)).toBe(true)
    expect(openSealedSecret(approval.sealed, vault.box.privateKey, record.hash)).toBe('hunter2')
    expect(JSON.stringify(approval)).not.toContain('hunter2')
  })

  test('refuses an empty secret before asking for Face ID', async () => {
    const vault = makeVault()
    const phone = makePhone()
    const record = await makeRecord(vault)
    await expect(buildApproval({ record, pinned: pinFor(vault, phone), secret: '', sign: phone.sign })).rejects.toThrow()
    expect(phone.sign).not.toHaveBeenCalled()
  })

  test('propagates a cancelled Face ID prompt', async () => {
    const vault = makeVault()
    const record = await makeRecord(vault)
    const sign = jest.fn().mockRejectedValue(Object.assign(new Error('Cancelled'), { code: 'E_CANCELLED' }))
    await expect(buildApproval({ record, pinned: pinFor(vault, makePhone()), secret: 'x', sign })).rejects.toMatchObject({ code: 'E_CANCELLED' })
  })
})

test('buildDenial carries no secret and no signature', async () => {
  const vault = makeVault()
  const phone = makePhone()
  const record = await makeRecord(vault)
  expect(buildDenial(record, pinFor(vault, phone), NOW)).toEqual({
    v: 1,
    requestId: record.descriptor.id,
    requestHash: record.hash,
    decision: 'deny',
    sealed: null,
    signedAt: NOW,
    approvalKeyId: approvalKeyId(phone.pub),
    signature: '',
  })
})

describe('pairing messages', () => {
  const vault = makeVault()
  const offer = {
    v: 1,
    pairingId: 'a1'.repeat(16),
    secret: 'b2'.repeat(32),
    vaultSignPub: vault.signPub,
    vaultBoxPub: vault.box.publicKey,
    host: 'mini',
    expiresAt: NOW + 300_000,
  }
  const fields = (approvalPub) => ({ pairingId: offer.pairingId, vaultSignPub: offer.vaultSignPub, vaultBoxPub: offer.vaultBoxPub, approvalPub })

  test('the pair request carries the phone MAC over both keys', () => {
    const phone = makePhone()
    const req = buildPairRequest(offer, phone.pub, 'iPhone')
    expect(req).toEqual({
      v: 1,
      pairingId: offer.pairingId,
      approvalPub: phone.pub,
      deviceName: 'iPhone',
      mac: vaultPairingMac(offer.secret, 'phone', fields(phone.pub)),
    })
  })

  test('accepts only a reply MACed by the vault with the one-time secret', () => {
    const phone = makePhone()
    const good = { approvalKeyId: approvalKeyId(phone.pub), mac: vaultPairingMac(offer.secret, 'vault', fields(phone.pub)) }
    expect(verifyPairResult(offer, phone.pub, good)).toBe(true)
    // An agent that echoes the phone's own MAC back.
    expect(verifyPairResult(offer, phone.pub, { ...good, mac: vaultPairingMac(offer.secret, 'phone', fields(phone.pub)) })).toBe(false)
    // A MAC made without the secret.
    expect(verifyPairResult(offer, phone.pub, { ...good, mac: vaultPairingMac('c3'.repeat(32), 'vault', fields(phone.pub)) })).toBe(false)
    // The vault registered some other key.
    expect(verifyPairResult(offer, phone.pub, { ...good, approvalKeyId: approvalKeyId(makePhone().pub) })).toBe(false)
    expect(verifyPairResult(offer, phone.pub, {})).toBe(false)
  })

  test('pins the keys from the QR code', () => {
    const phone = makePhone()
    expect(pinnedVaultFromOffer(offer, phone.pub, 'tag', NOW)).toEqual({
      vaultSignPub: vault.signPub,
      vaultBoxPub: vault.box.publicKey,
      vaultKeyId: vault.keyId,
      approvalKeyId: approvalKeyId(phone.pub),
      approvalKeyTag: 'tag',
      host: 'mini',
      pairedAt: NOW,
    })
  })
})
