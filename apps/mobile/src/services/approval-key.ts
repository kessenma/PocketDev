/**
 * The phone's approval key for secret requests: a P-256 key in the Secure Enclave that
 * signs only after Face ID (see ios/Mobile/SecureApprovalKey.swift). One key per server,
 * so forgetting one vault doesn't affect another.
 */
import { NativeModules, Platform } from 'react-native'
import { bytesToHex } from '@pocketdev/shared/crypto'

export type BiometryKind = 'faceID' | 'touchID' | 'opticID' | 'none'

export interface ApprovalKeyStatus {
  secureEnclave: boolean
  biometry: BiometryKind
}

export interface ApprovalKeyInfo {
  /** Uncompressed P-256 public key (65 bytes), hex. */
  publicKey: string
  /** False only where there's no Secure Enclave (the Simulator). */
  secureEnclave: boolean
}

interface NativeApprovalKey {
  getStatus(): Promise<ApprovalKeyStatus>
  getOrCreateKey(tag: string): Promise<ApprovalKeyInfo>
  sign(tag: string, messageHex: string, prompt: string): Promise<string>
  deleteKey(tag: string): Promise<{ deleted: boolean }>
}

export class ApprovalKeyError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ApprovalKeyError'
    this.code = code
  }
}

function native(): NativeApprovalKey {
  const mod = NativeModules.SecureApprovalKey as NativeApprovalKey | undefined
  if (Platform.OS !== 'ios' || !mod) {
    throw new ApprovalKeyError('E_UNAVAILABLE', 'Approving secret requests needs the iOS app.')
  }
  return mod
}

function wrap(error: unknown): ApprovalKeyError {
  if (error instanceof ApprovalKeyError) return error
  const e = error as { code?: unknown; message?: unknown }
  const code = typeof e?.code === 'string' ? e.code : 'E_UNKNOWN'
  const message = typeof e?.message === 'string' ? e.message : 'Approval key error'
  return new ApprovalKeyError(code, message)
}

export function isApprovalKeySupported(): boolean {
  return Platform.OS === 'ios' && !!NativeModules.SecureApprovalKey
}

/** Keychain tag for a server's approval key. */
export function approvalKeyTag(serverKey: string): string {
  return `run.pocketdev.approval.${serverKey.replace(/[^A-Za-z0-9.-]/g, '_')}`
}

export async function getApprovalKeyStatus(): Promise<ApprovalKeyStatus> {
  try {
    return await native().getStatus()
  } catch (e) {
    throw wrap(e)
  }
}

/** Returns the key for `tag`, creating it if needed. Never prompts. */
export async function getOrCreateApprovalKey(tag: string): Promise<ApprovalKeyInfo> {
  try {
    const info = await native().getOrCreateKey(tag)
    if (!/^04[0-9a-f]{128}$/.test(info.publicKey)) {
      throw new ApprovalKeyError('E_KEY', 'The approval key has an unexpected format.')
    }
    return info
  } catch (e) {
    throw wrap(e)
  }
}

/** Sign `message` after Face ID. Returns a DER ECDSA signature, hex. */
export async function signWithApprovalKey(tag: string, message: Uint8Array, prompt: string): Promise<string> {
  try {
    return await native().sign(tag, bytesToHex(message), prompt)
  } catch (e) {
    throw wrap(e)
  }
}

export async function deleteApprovalKey(tag: string): Promise<void> {
  try {
    await native().deleteKey(tag)
  } catch (e) {
    throw wrap(e)
  }
}

export function isApprovalCancelled(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'E_CANCELLED'
}
