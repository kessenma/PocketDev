import { describe, expect, test } from 'bun:test'
import { p256 } from '@noble/curves/nist.js'
import { bytesToHex } from './auth-token.js'
import {
  approvalKeyId,
  canonicalJson,
  decodeVaultPairingOffer,
  encodeVaultPairingOffer,
  formatFingerprint,
  generateBoxKeypair,
  isValidP256PublicKey,
  newSecretRequestId,
  openSealedSecret,
  sealSecret,
  secretApprovalMessage,
  secretRequestHash,
  timingSafeEqualHex,
  vaultPairingMac,
  verifySecretApproval,
} from './secrets.js'
import type { SecretApproval, SecretRequestDescriptor, VaultPairingOffer } from '../types/secrets.js'

function descriptor(overrides: Partial<SecretRequestDescriptor> = {}): SecretRequestDescriptor {
  return {
    v: 1,
    id: newSecretRequestId(),
    kind: 'run',
    name: 'namecheap-api',
    argv: ['nc-dns', 'set', 'console', 'A', '1.2.3.4'],
    executable: '/usr/local/bin/nc-dns',
    executableSha256: 'ab'.repeat(32),
    cwd: '/home/dev',
    reason: 'update DNS',
    requester: { user: 'dev', label: null },
    host: 'mini',
    runAs: 'dev',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_300_000,
    vaultKeyId: '0123456789abcdef',
    ...overrides,
  }
}

/** Sign like iOS SecKeyCreateSignature(.ecdsaSignatureMessageX962SHA256): DER, SHA-256 of the message. */
function phoneKey() {
  const sk = p256.utils.randomSecretKey()
  const pub = bytesToHex(p256.getPublicKey(sk, false))
  const signApproval = (fields: Omit<SecretApproval, 'v' | 'approvalKeyId' | 'signature'>): SecretApproval => ({
    v: 1,
    ...fields,
    approvalKeyId: approvalKeyId(pub),
    signature: bytesToHex(p256.sign(secretApprovalMessage(fields), sk, { format: 'der' })),
  })
  return { pub, signApproval }
}

describe('canonicalJson', () => {
  test('sorts keys at every level and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null }, u: undefined })).toBe(
      '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}',
    )
  })
  test('rejects non-plain values', () => {
    expect(() => canonicalJson({ d: new Date() })).toThrow()
    expect(() => canonicalJson(Number.NaN)).toThrow()
  })
})

describe('secretRequestHash', () => {
  test('is stable under key order and changes with any field', () => {
    const d = descriptor()
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(d).reverse())))
    expect(secretRequestHash(reordered)).toBe(secretRequestHash(d))
    expect(secretRequestHash({ ...d, argv: [...d.argv, '--force'] })).not.toBe(secretRequestHash(d))
    expect(secretRequestHash({ ...d, cwd: '/tmp' })).not.toBe(secretRequestHash(d))
  })
})

describe('sealed secrets', () => {
  test('round trip', () => {
    const vault = generateBoxKeypair()
    const hash = secretRequestHash(descriptor())
    const sealed = sealSecret('hunter2 🔑', vault.publicKey, hash)
    expect(sealed.ct).not.toContain(bytesToHex(new TextEncoder().encode('hunter2')))
    expect(openSealedSecret(sealed, vault.privateKey, hash)).toBe('hunter2 🔑')
  })

  test('fails for another key, another request, or altered ciphertext', () => {
    const vault = generateBoxKeypair()
    const other = generateBoxKeypair()
    const hash = secretRequestHash(descriptor())
    const sealed = sealSecret('s3cret', vault.publicKey, hash)
    expect(() => openSealedSecret(sealed, other.privateKey, hash)).toThrow()
    expect(() => openSealedSecret(sealed, vault.privateKey, secretRequestHash(descriptor()))).toThrow()
    const flipped = sealed.ct.slice(0, -2) + (sealed.ct.endsWith('00') ? '01' : '00')
    expect(() => openSealedSecret({ ...sealed, ct: flipped }, vault.privateKey, hash)).toThrow()
  })

  test('each seal is different', () => {
    const vault = generateBoxKeypair()
    const a = sealSecret('x', vault.publicKey, 'h')
    const b = sealSecret('x', vault.publicKey, 'h')
    expect(a.epk).not.toBe(b.epk)
    expect(a.ct).not.toBe(b.ct)
  })
})

describe('approval signatures', () => {
  test('verify, and break when any covered field changes', () => {
    const phone = phoneKey()
    const vault = generateBoxKeypair()
    const d = descriptor()
    const hash = secretRequestHash(d)
    const approval = phone.signApproval({
      requestId: d.id,
      requestHash: hash,
      decision: 'approve',
      sealed: sealSecret('pw', vault.publicKey, hash),
      signedAt: 1_700_000_001_000,
    })
    expect(verifySecretApproval(approval, phone.pub)).toBe(true)
    expect(verifySecretApproval({ ...approval, decision: 'deny' }, phone.pub)).toBe(false)
    expect(verifySecretApproval({ ...approval, requestHash: secretRequestHash(descriptor()) }, phone.pub)).toBe(false)
    expect(verifySecretApproval({ ...approval, sealed: sealSecret('pw', vault.publicKey, hash) }, phone.pub)).toBe(false)
    expect(verifySecretApproval({ ...approval, signedAt: approval.signedAt + 1 }, phone.pub)).toBe(false)
    expect(verifySecretApproval(approval, phoneKey().pub)).toBe(false)
    expect(verifySecretApproval({ ...approval, signature: 'zz' }, phone.pub)).toBe(false)
  })

  test('accepts high-S signatures (iOS does not normalize S)', () => {
    const sk = p256.utils.randomSecretKey()
    const pub = bytesToHex(p256.getPublicKey(sk, false))
    const fields = { requestId: 'sr_x', requestHash: 'h', decision: 'deny' as const, sealed: null, signedAt: 1 }
    const sig = p256.Signature.fromBytes(p256.sign(secretApprovalMessage(fields), sk, { format: 'der' }), 'der')
    const highS = new p256.Signature(sig.r, p256.Point.Fn.ORDER - sig.s)
    const approval: SecretApproval = {
      v: 1,
      ...fields,
      approvalKeyId: approvalKeyId(pub),
      signature: bytesToHex(highS.toBytes('der')),
    }
    expect(verifySecretApproval(approval, pub)).toBe(true)
  })

  test('isValidP256PublicKey', () => {
    expect(isValidP256PublicKey(phoneKey().pub)).toBe(true)
    expect(isValidP256PublicKey('04' + '00'.repeat(64))).toBe(false)
    expect(isValidP256PublicKey('abcd')).toBe(false)
  })
})

describe('pairing', () => {
  const offer: VaultPairingOffer = {
    v: 1,
    pairingId: 'a1'.repeat(16),
    secret: 'b2'.repeat(32),
    vaultSignPub: 'c3'.repeat(32),
    vaultBoxPub: 'd4'.repeat(32),
    host: "Kyle's mini.local",
    expiresAt: 1_700_000_000_000,
  }

  test('QR URL round trip', () => {
    const url = encodeVaultPairingOffer(offer)
    expect(url.startsWith('pocketdev://vault-pair?')).toBe(true)
    expect(url.length).toBeLessThan(320)
    expect(decodeVaultPairingOffer(url)).toEqual(offer)
  })

  test('rejects malformed offers', () => {
    expect(decodeVaultPairingOffer('pocketdev://pair?code=1')).toBeNull()
    expect(decodeVaultPairingOffer(encodeVaultPairingOffer({ ...offer, secret: 'short' }))).toBeNull()
    expect(decodeVaultPairingOffer(encodeVaultPairingOffer(offer).replace('v=1', 'v=2'))).toBeNull()
  })

  test('MACs differ by role and bind both keys', () => {
    const fields = { pairingId: offer.pairingId, vaultSignPub: offer.vaultSignPub, vaultBoxPub: offer.vaultBoxPub, approvalPub: phoneKey().pub }
    const phone = vaultPairingMac(offer.secret, 'phone', fields)
    expect(phone).not.toBe(vaultPairingMac(offer.secret, 'vault', fields))
    expect(phone).not.toBe(vaultPairingMac(offer.secret, 'phone', { ...fields, approvalPub: phoneKey().pub }))
    expect(phone).not.toBe(vaultPairingMac('e5'.repeat(32), 'phone', fields))
    expect(timingSafeEqualHex(phone, vaultPairingMac(offer.secret, 'phone', fields))).toBe(true)
    expect(timingSafeEqualHex(phone, phone.slice(0, -1) + '0')).toBe(phone.endsWith('0'))
  })

  test('formatFingerprint', () => {
    expect(formatFingerprint('ab12cd34ef567890')).toBe('ab12 cd34 ef56 7890')
  })
})
