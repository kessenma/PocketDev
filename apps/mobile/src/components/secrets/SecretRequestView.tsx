import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native'
import { KeyRound, ShieldCheck, ShieldOff, ShieldAlert } from 'lucide-react-native'
import { borderRadius, spacing } from '@pocketdev/shared/theme'
import { formatFingerprint } from '@pocketdev/shared/crypto'
import type { SecretRequestRecord, SecretRequestStatus } from '@pocketdev/shared/types'
import { useTheme } from '../../contexts/ThemeContext'
import { typeStyles } from '../../theme/typography'
import { Button } from '../ui/Button'
import Badge from '../ui/Badge'
import { useConnectionStore } from '../../stores/connection'
import { serverKeyFor, useSecretsStore } from '../../stores/secrets'
import { getPinnedVault } from '../../services/storage'
import { getSudoPassword } from '../../services/secure-storage'
import { forgetSecret, getRememberedSecret, rememberSecret } from '../../services/remembered-secrets'
import { isApprovalCancelled, signWithApprovalKey } from '../../services/approval-key'
import {
  buildApproval,
  buildDenial,
  checkSecretRequest,
  describeProblem,
  faceIdPrompt,
  secretTitle,
  type RequestCheck,
} from '../../services/secret-approval'
import RequestDetails from './RequestDetails'
import SecretInputSection from './SecretInputSection'
import ExpiryCountdown from './ExpiryCountdown'

type Props = {
  requestId: string
  onClose: () => void
  onOpenPairing: () => void
}

type Outcome = { status: SecretRequestStatus; detail: string | null; byThisPhone: boolean }

export function outcomeText(o: Outcome, host: string): string {
  switch (o.status) {
    case 'approved':
      return o.byThisPhone
        ? `Approved. The command runs on ${host}${o.detail ? ` (${o.detail})` : ''}.`
        : 'This request was already approved.'
    case 'denied':
      return o.byThisPhone ? 'Denied. Nothing was sent.' : 'This request was already denied.'
    case 'expired':
      return 'This request expired before it was answered.'
    case 'cancelled':
      return 'The program stopped waiting for an answer.'
    case 'failed':
      return `The vault could not use the approval${o.detail ? `: ${o.detail}` : '.'}`
    default:
      return 'Waiting for the vault…'
  }
}

export default function SecretRequestView({ requestId, onClose, onOpenPairing }: Props) {
  const { colors } = useTheme()
  const server = useConnectionStore((s) => s.server)
  const record = useSecretsStore((s) => s.requests.get(requestId)) as SecretRequestRecord | undefined
  const fetchOne = useSecretsStore((s) => s.fetchOne)
  const respond = useSecretsStore((s) => s.respond)

  const pinned = useMemo(() => (server ? getPinnedVault(serverKeyFor(server)) : null), [server])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [check, setCheck] = useState<RequestCheck | null>(null)
  const [secret, setSecret] = useState('')
  const [remember, setRemember] = useState(false)
  const [hasRemembered, setHasRemembered] = useState(false)
  const [hasSudoPassword, setHasSudoPassword] = useState(false)
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [recheckTick, setRecheckTick] = useState(0)

  // Always fetch by id: a push or a reconnect may have missed the WebSocket event.
  useEffect(() => {
    fetchOne(requestId).catch((err) => setLoadError(err instanceof Error ? err.message : 'Could not load the request'))
  }, [fetchOne, requestId])

  useEffect(() => {
    if (!record) return
    let cancelled = false
    checkSecretRequest(record, pinned).then((c) => { if (!cancelled) setCheck(c) })
    return () => { cancelled = true }
  }, [record, pinned, recheckTick])

  // A request answered elsewhere (or expired) while this screen is open.
  useEffect(() => {
    if (record && record.status !== 'pending' && !outcome && !busy) {
      setOutcome({ status: record.status, detail: record.detail, byThisPhone: false })
    }
  }, [record, outcome, busy])

  const descriptor = record?.descriptor
  const trusted = check?.trusted === true

  useEffect(() => {
    if (!descriptor || !pinned || !trusted || descriptor.kind === 'reveal') return
    let cancelled = false
    getRememberedSecret(pinned.vaultKeyId, descriptor.name).then((value) => {
      if (cancelled || !value) return
      setSecret((current) => current || value)
      setHasRemembered(true)
      setRemember(true)
    })
    return () => { cancelled = true }
  }, [descriptor, pinned, trusted])

  useEffect(() => {
    if (!server || descriptor?.kind !== 'sudo') return
    getSudoPassword(server.ip).then((pw) => setHasSudoPassword(!!pw)).catch(() => {})
  }, [server, descriptor?.kind])

  const handleUseSudoPassword = useCallback(async () => {
    if (!server) return
    const pw = await getSudoPassword(server.ip).catch(() => null)
    if (pw) setSecret(pw)
  }, [server])

  const handleForgetRemembered = useCallback(async () => {
    if (!pinned || !descriptor) return
    await forgetSecret(pinned.vaultKeyId, descriptor.name).catch(() => {})
    setHasRemembered(false)
    setRemember(false)
    setSecret('')
  }, [pinned, descriptor])

  const handleApprove = useCallback(async () => {
    if (!record || !pinned || !check?.canApprove) return
    setBusy('approve')
    setActionError(null)
    const d = record.descriptor
    try {
      const approval = await buildApproval({
        record,
        pinned,
        secret,
        sign: (message) => signWithApprovalKey(pinned.approvalKeyTag, message, faceIdPrompt(d)),
      })
      const result = await respond(approval)
      if (d.kind !== 'reveal') {
        if (remember) await rememberSecret(pinned.vaultKeyId, d.name, secret).catch(() => {})
        else if (hasRemembered) await forgetSecret(pinned.vaultKeyId, d.name).catch(() => {})
      }
      setSecret('')
      setOutcome({ status: result.status, detail: result.detail, byThisPhone: true })
    } catch (err) {
      if (!isApprovalCancelled(err)) {
        setActionError(err instanceof Error ? err.message : 'Approval failed')
      }
    } finally {
      setBusy(null)
    }
  }, [record, pinned, check, secret, respond, remember, hasRemembered])

  const handleDeny = useCallback(async () => {
    if (!record) return
    setBusy('deny')
    setActionError(null)
    try {
      const result = await respond(buildDenial(record, pinned))
      setSecret('')
      setOutcome({ status: result.status, detail: result.detail, byThisPhone: true })
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not send the answer')
    } finally {
      setBusy(null)
    }
  }, [record, pinned, respond])

  const handleExpire = useCallback(() => setRecheckTick((n) => n + 1), [])

  if (!record || !descriptor) {
    return (
      <View style={styles.centered}>
        {loadError ? (
          <>
            <Text style={[typeStyles.body, styles.centerText, { color: colors.text }]}>{loadError}</Text>
            <Button variant="secondary" onPress={onClose}>Close</Button>
          </>
        ) : (
          <ActivityIndicator color={colors.text} />
        )}
      </View>
    )
  }

  if (descriptor.id !== requestId) {
    return (
      <View style={styles.centered}>
        <Text style={[typeStyles.body, styles.centerText, { color: colors.text }]}>
          The server returned a different request than the one you opened. Nothing was approved.
        </Text>
        <Button variant="secondary" onPress={onClose}>Close</Button>
      </View>
    )
  }

  const problem = check ? describeProblem(check) : null
  const pending = record.status === 'pending' && !outcome
  const canApprove = !!check?.canApprove && pending && !!secret && !busy

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.header}>
        <KeyRound size={22} color={colors.text} strokeWidth={2.25} />
        <View style={styles.headerText}>
          <Text style={[styles.headline, { color: colors.text }]}>
            {descriptor.kind === 'sudo' ? 'sudo requested' : `${descriptor.name} requested`}
          </Text>
          {pending ? <ExpiryCountdown expiresAt={descriptor.expiresAt} onExpire={handleExpire} /> : null}
        </View>
        {check ? (
          <Badge
            label={check.trusted ? 'Signed by your vault' : 'Not verified'}
            color={check.trusted ? colors.accentGreen : colors.accentRed}
          />
        ) : null}
      </View>

      {problem && pending ? (
        <View style={[styles.alert, { borderColor: colors.accentRed, backgroundColor: colors.errorBackground }]}>
          <ShieldAlert size={18} color={colors.accentRed} strokeWidth={2.25} />
          <Text style={[styles.alertText, { color: colors.text }]}>{problem}</Text>
        </View>
      ) : null}
      {check?.problems.includes('not_paired') && pending ? (
        <Button variant="secondary" onPress={onOpenPairing}>Pair this phone with the vault</Button>
      ) : null}

      <RequestDetails descriptor={descriptor} />

      {pinned ? (
        <Text style={[typeStyles.meta, { color: colors.textTertiary }]}>
          Vault key {formatFingerprint(pinned.vaultKeyId)}
        </Text>
      ) : null}

      {outcome ? (
        <View style={[styles.outcome, { borderColor: colors.border, backgroundColor: colors.panelAlt }]}>
          <Text style={[typeStyles.bodyStrong, { color: colors.text }]}>{outcomeText(outcome, descriptor.host)}</Text>
          <Button variant="secondary" onPress={onClose}>Done</Button>
        </View>
      ) : (
        <>
          {check?.trusted ? (
            <SecretInputSection
              kind={descriptor.kind}
              title={secretTitle(descriptor)}
              value={secret}
              onChangeValue={setSecret}
              remember={remember}
              onChangeRemember={setRemember}
              hasRemembered={hasRemembered}
              onForgetRemembered={handleForgetRemembered}
              hasSudoPassword={hasSudoPassword}
              onUseSudoPassword={handleUseSudoPassword}
              editable={pending && !busy}
            />
          ) : null}

          {actionError ? (
            <Text style={[typeStyles.bodySmall, { color: colors.accentRed }]}>{actionError}</Text>
          ) : null}

          <View style={styles.buttons}>
            <View style={styles.flex}>
              <Button
                variant="danger"
                leftIcon={ShieldOff}
                onPress={handleDeny}
                loading={busy === 'deny'}
                disabled={!pending || busy !== null}
              >
                Deny
              </Button>
            </View>
            {check?.trusted ? (
              <View style={styles.flex}>
                <Button
                  leftIcon={ShieldCheck}
                  onPress={handleApprove}
                  loading={busy === 'approve'}
                  disabled={!canApprove}
                >
                  Approve
                </Button>
              </View>
            ) : null}
          </View>
          <Text style={[typeStyles.meta, { color: colors.textTertiary }]}>
            Approve only commands you recognise. An approved command runs as {descriptor.runAs} and could pass the secret on.
          </Text>
        </>
      )}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: {
    padding: spacing[4],
    gap: spacing[4],
    paddingBottom: spacing[8],
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing[6],
    gap: spacing[4],
  },
  centerText: {
    textAlign: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  headline: {
    ...typeStyles.sectionTitle,
  },
  alert: {
    flexDirection: 'row',
    gap: spacing[2],
    borderWidth: 2,
    borderRadius: borderRadius.lg,
    padding: spacing[3],
  },
  alertText: {
    ...typeStyles.bodySmall,
    flex: 1,
    fontWeight: '600',
  },
  outcome: {
    borderWidth: 1,
    borderRadius: borderRadius.lg,
    padding: spacing[4],
    gap: spacing[3],
  },
  buttons: {
    flexDirection: 'row',
    gap: spacing[2],
  },
  flex: {
    flex: 1,
  },
})
