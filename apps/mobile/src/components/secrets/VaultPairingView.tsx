import React, { useCallback, useMemo, useState } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import { Camera, Link2, ShieldCheck } from 'lucide-react-native'
import DeviceInfo from 'react-native-device-info'
import { borderRadius, spacing } from '@pocketdev/shared/theme'
import { decodeVaultPairingOffer, formatFingerprint, vaultKeyId } from '@pocketdev/shared/crypto'
import type { VaultPairingOffer } from '@pocketdev/shared/types'
import { useTheme } from '../../contexts/ThemeContext'
import { typeStyles } from '../../theme/typography'
import { Button } from '../ui/Button'
import { Card, CardDescription, CardTitle } from '../ui/Card'
import QRScanner from '../QRScanner'
import { useConnectionStore } from '../../stores/connection'
import { serverKeyFor, useSecretsStore } from '../../stores/secrets'
import { getPinnedVault } from '../../services/storage'
import { postVaultPair } from '../../services/api'
import { pairPhoneWithVault, type VaultPairingOutcome } from '../../services/vault-pairing'
import { isPairingOfferExpired } from '../../services/secret-approval'
import ExpiryCountdown from './ExpiryCountdown'

type Props = {
  onDone: () => void
}

type Step =
  | { kind: 'intro' }
  | { kind: 'scanning' }
  | { kind: 'confirm'; offer: VaultPairingOffer }
  | { kind: 'done'; outcome: VaultPairingOutcome }

function deviceName(): string {
  try {
    return DeviceInfo.getDeviceNameSync() || DeviceInfo.getModel() || 'iPhone'
  } catch {
    return 'iPhone'
  }
}

export default function VaultPairingView({ onDone }: Props) {
  const { colors } = useTheme()
  const server = useConnectionStore((s) => s.server)
  const fetchVaultStatus = useSecretsStore((s) => s.fetchVaultStatus)
  const existing = useMemo(() => (server ? getPinnedVault(serverKeyFor(server)) : null), [server])
  const [step, setStep] = useState<Step>({ kind: 'intro' })
  const [error, setError] = useState<string | null>(null)
  const [pairing, setPairing] = useState(false)

  const acceptRaw = useCallback((value: string) => {
    const offer = decodeVaultPairingOffer(value)
    if (!offer) return false
    if (isPairingOfferExpired(offer)) {
      setError('That QR code has expired. Run the pair command again on the server.')
      setStep({ kind: 'intro' })
      return true
    }
    setError(null)
    setStep({ kind: 'confirm', offer })
    return true
  }, [])

  const handlePair = useCallback(async (offer: VaultPairingOffer) => {
    if (!server) return
    setPairing(true)
    setError(null)
    try {
      const outcome = await pairPhoneWithVault(offer, serverKeyFor(server), deviceName(), {
        post: (request) => postVaultPair(server.ip, server.port, request),
      })
      setStep({ kind: 'done', outcome })
      fetchVaultStatus().catch(() => {})
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing failed')
    } finally {
      setPairing(false)
    }
  }, [server, fetchVaultStatus])

  return (
    <ScrollView contentContainerStyle={styles.content}>
      {step.kind === 'intro' || step.kind === 'scanning' ? (
        <Card style={styles.card}>
          <CardTitle align="left">Pair with the secret vault</CardTitle>
          <CardDescription>
            On the server, run this in a terminal, then scan the QR code it shows. It needs your password, so
            programs on the server can't pair a phone of their own.
          </CardDescription>
          <View style={[styles.codeBox, { backgroundColor: colors.panelAlt, borderColor: colors.border }]}>
            <Text style={[styles.code, { color: colors.text }]} selectable>sudo pocketdev-vault pair</Text>
          </View>
          {existing ? (
            <Text style={[typeStyles.bodySmall, { color: colors.textSecondary }]}>
              This phone is paired with vault {formatFingerprint(existing.vaultKeyId)}. Pairing again replaces it.
            </Text>
          ) : null}
          <Button leftIcon={Camera} onPress={() => { setError(null); setStep({ kind: 'scanning' }) }} disabled={!server}>
            Scan QR code
          </Button>
        </Card>
      ) : null}

      {step.kind === 'confirm' ? (
        <Card style={styles.card}>
          <CardTitle align="left">Check the vault key</CardTitle>
          <CardDescription>
            Make sure this matches the vault key printed under the QR code on {step.offer.host}.
          </CardDescription>
          <Text style={[styles.fingerprint, { color: colors.text }]} selectable>
            {formatFingerprint(vaultKeyId(step.offer.vaultSignPub))}
          </Text>
          <ExpiryCountdown expiresAt={step.offer.expiresAt} />
          <Text style={[typeStyles.meta, { color: colors.textTertiary }]}>
            Pairing creates an approval key in this phone's Secure Enclave. Approving a request will need Face ID.
          </Text>
          <Button leftIcon={Link2} onPress={() => handlePair(step.offer)} loading={pairing}>
            Pair
          </Button>
          <Button variant="quiet" onPress={() => setStep({ kind: 'intro' })} disabled={pairing}>
            Cancel
          </Button>
        </Card>
      ) : null}

      {step.kind === 'done' ? (
        <Card style={styles.card} accentColor={colors.accentGreen}>
          <CardTitle align="left" icon={<ShieldCheck size={18} color={colors.accentGreen} strokeWidth={2.25} />}>
            Paired
          </CardTitle>
          <CardDescription>
            Vault {formatFingerprint(step.outcome.pinned.vaultKeyId)} on {step.outcome.pinned.host} will now send secret
            requests to this phone.
          </CardDescription>
          {!step.outcome.secureEnclave ? (
            <Text style={[typeStyles.bodySmall, { color: colors.accentRed }]}>
              This device has no Secure Enclave (Simulator?), so the approval key is a normal Keychain key.
            </Text>
          ) : null}
          <Button onPress={onDone}>Done</Button>
        </Card>
      ) : null}

      {error ? <Text style={[typeStyles.bodySmall, { color: colors.accentRed }]}>{error}</Text> : null}

      {step.kind === 'scanning' ? (
        <QRScanner
          visible
          acceptRaw={acceptRaw}
          hint="Point at the QR code from pocketdev-vault pair"
          onClose={() => setStep({ kind: 'intro' })}
        />
      ) : null}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: {
    padding: spacing[4],
    gap: spacing[4],
  },
  card: {
    gap: spacing[3],
  },
  codeBox: {
    borderWidth: 1,
    borderRadius: borderRadius.lg,
    padding: spacing[3],
  },
  code: {
    ...typeStyles.mono,
    fontSize: 14,
  },
  fingerprint: {
    ...typeStyles.mono,
    fontSize: 22,
    letterSpacing: 1,
  },
})
