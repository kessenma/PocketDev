import { bytesToHex, sign } from '@pocketdev/shared/crypto'
import { loadDeviceKeypair } from './device-key'

/** Sign with the device key. Returns the signature as hex. */
export async function signBytes(message: Uint8Array): Promise<string> {
  const keypair = await loadDeviceKeypair()
  if (!keypair) throw new Error('No device keypair found')
  return bytesToHex(await sign(message, keypair.privateKey))
}
