import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native'
import { ChevronRight, KeyRound, Link2, Trash2 } from 'lucide-react-native'
import { borderRadius, spacing } from '@pocketdev/shared/theme'
import { formatFingerprint } from '@pocketdev/shared/crypto'
import { useTheme } from '../../contexts/ThemeContext'
import { typeStyles } from '../../theme/typography'
import { Card, CardTitle } from '../ui/Card'
import { Button } from '../ui/Button'
import Badge from '../ui/Badge'
import { useConnectionStore } from '../../stores/connection'
import { selectPendingRequests, serverKeyFor, useSecretsStore } from '../../stores/secrets'
import { getPinnedVault, type PinnedVault } from '../../services/storage'
import { forgetVaultOnPhone } from '../../services/vault-pairing'
import { isApprovalKeySupported } from '../../services/approval-key'

type Props = {
  onPair: () => void
  onOpenRequest: (requestId: string) => void
}

/** Settings → Server: vault status, this phone's pairing, and pending requests. */
export default function SecretVaultCard({ onPair, onOpenRequest }: Props) {
  const { colors } = useTheme()
  const server = useConnectionStore((s) => s.server)
  const status = useConnectionStore((s) => s.status)
  const vaultStatus = useSecretsStore((s) => s.vaultStatus)
  const vaultStatusError = useSecretsStore((s) => s.vaultStatusError)
  const requests = useSecretsStore((s) => s.requests)
  const fetchVaultStatus = useSecretsStore((s) => s.fetchVaultStatus)
  const fetchAll = useSecretsStore((s) => s.fetchAll)
  const [pinned, setPinned] = useState<PinnedVault | null>(() => (server ? getPinnedVault(serverKeyFor(server)) : null))

  const pending = useMemo(() => selectPendingRequests({ requests }), [requests])

  useEffect(() => {
    if (status !== 'connected') return
    fetchVaultStatus().catch(() => {})
    fetchAll().catch(() => {})
  }, [status, fetchVaultStatus, fetchAll])

  // Pairing happens on another screen; re-read the pin whenever the vault status refreshes.
  useEffect(() => {
    setPinned(server ? getPinnedVault(serverKeyFor(server)) : null)
  }, [server, vaultStatus])

  const handleForget = useCallback(() => {
    if (!server) return
    Alert.alert(
      'Forget the vault on this phone?',
      "This phone will stop trusting the vault and deletes its approval key. The vault keeps this phone's key until you remove it there.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Forget',
          style: 'destructive',
          onPress: async () => {
            await forgetVaultOnPhone(serverKeyFor(server))
            setPinned(null)
          },
        },
      ],
    )
  }, [server])

  if (!server || !isApprovalKeySupported()) return null

  const info = vaultStatus?.info ?? null
  const reachable = vaultStatus?.reachable === true
  const mismatch = !!(pinned && info && info.vaultKeyId !== pinned.vaultKeyId)
  const statusLabel = vaultStatusError ? 'Unavailable' : !vaultStatus ? '…' : reachable ? 'Running' : 'Not installed'
  const statusColor = reachable ? colors.accentGreen : vaultStatusError ? colors.textTertiary : colors.accentYellow

  return (
    <Card style={styles.card} accentColor={colors.bracketAccent}>
      <CardTitle>Secret vault</CardTitle>

      <View style={styles.row}>
        <View style={styles.labelRow}>
          <KeyRound size={14} color={colors.textSecondary} strokeWidth={2} />
          <Text style={[styles.label, { color: colors.textSecondary }]}>Vault on this server</Text>
        </View>
        <Badge label={statusLabel} color={statusColor} />
      </View>

      {!reachable && vaultStatus && !vaultStatusError ? (
        <Text style={[typeStyles.meta, { color: colors.textTertiary }]}>
          {vaultStatus.error ?? 'Install the vault on the server to let programs request secrets from this phone.'}
        </Text>
      ) : null}

      <View style={styles.row}>
        <Text style={[styles.label, { color: colors.textSecondary }]}>This phone</Text>
        <Text style={[styles.value, { color: colors.text }]}>
          {pinned ? `Paired · ${formatFingerprint(pinned.vaultKeyId)}` : 'Not paired'}
        </Text>
      </View>

      {mismatch ? (
        <Text style={[typeStyles.bodySmall, { color: colors.accentRed }]}>
          The vault on this server now has a different key than the one this phone paired with. Pair again if you reinstalled it.
        </Text>
      ) : null}

      {pending.length > 0 ? (
        <View style={styles.pendingList}>
          <Text style={[styles.label, { color: colors.textSecondary }]}>Waiting for you</Text>
          {pending.map((r) => (
            <TouchableOpacity
              key={r.descriptor.id}
              onPress={() => onOpenRequest(r.descriptor.id)}
              style={[styles.pendingRow, { borderColor: colors.border, backgroundColor: colors.panelAlt }]}
              activeOpacity={0.7}
            >
              <View style={styles.pendingText}>
                <Text style={[typeStyles.bodyStrong, { color: colors.text }]} numberOfLines={1}>
                  {r.descriptor.kind === 'sudo' ? 'sudo' : r.descriptor.name}
                </Text>
                <Text style={[typeStyles.meta, { color: colors.textTertiary }]} numberOfLines={1}>
                  {r.descriptor.argv.join(' ') || r.descriptor.reason}
                </Text>
              </View>
              <ChevronRight size={16} color={colors.textTertiary} />
            </TouchableOpacity>
          ))}
        </View>
      ) : null}

      <Button variant={pinned ? 'secondary' : 'primary'} leftIcon={Link2} onPress={onPair} disabled={!reachable && !pinned}>
        {pinned ? 'Pair again' : 'Pair this phone'}
      </Button>
      {pinned ? (
        <Button variant="quiet" leftIcon={Trash2} onPress={handleForget}>
          Forget on this phone
        </Button>
      ) : null}
    </Card>
  )
}

const styles = StyleSheet.create({
  card: {
    gap: spacing[3],
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing[2],
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1],
  },
  label: {
    ...typeStyles.bodySmall,
  },
  value: {
    ...typeStyles.bodySmall,
    fontWeight: '600',
    flexShrink: 1,
    textAlign: 'right',
  },
  pendingList: {
    gap: spacing[2],
  },
  pendingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
    borderWidth: 1,
    borderRadius: borderRadius.lg,
    padding: spacing[3],
  },
  pendingText: {
    flex: 1,
    gap: 2,
  },
})
