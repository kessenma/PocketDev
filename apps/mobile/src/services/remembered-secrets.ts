/**
 * Secrets the person chose to remember on this phone for future requests, one Keychain
 * item per vault and secret name. No extra biometric gate: approving still needs Face ID
 * for the signature, so one prompt per approval.
 */
import * as Keychain from 'react-native-keychain'

function service(vaultKeyId: string, name: string): string {
  return `run.pocketdev.secret.${vaultKeyId}.${name}`
}

export async function getRememberedSecret(vaultKeyId: string, name: string): Promise<string | null> {
  try {
    const creds = await Keychain.getGenericPassword({ service: service(vaultKeyId, name) })
    return creds ? creds.password : null
  } catch {
    return null
  }
}

export async function rememberSecret(vaultKeyId: string, name: string, value: string): Promise<void> {
  await Keychain.setGenericPassword(name, value, {
    service: service(vaultKeyId, name),
    accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  })
}

export async function forgetSecret(vaultKeyId: string, name: string): Promise<void> {
  await Keychain.resetGenericPassword({ service: service(vaultKeyId, name) })
}
