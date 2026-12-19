import React from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { borderRadius, spacing } from '@pocketdev/shared/theme'
import type { SecretRequestDescriptor } from '@pocketdev/shared/types'
import { useTheme } from '../../contexts/ThemeContext'
import { typeStyles } from '../../theme/typography'

type Props = {
  descriptor: SecretRequestDescriptor
}

/** Quote an argument the way a shell would need it, so the command reads unambiguously. */
export function shellQuote(arg: string): string {
  if (arg === '') return "''"
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

function Row({ label, value, mono, note }: { label: string; value: string; mono?: boolean; note?: string }) {
  const { colors } = useTheme()
  return (
    <View style={styles.row}>
      <Text style={[styles.label, { color: colors.textTertiary }]}>{label}</Text>
      <Text style={[mono ? styles.mono : styles.value, { color: colors.text }]} selectable>
        {value}
      </Text>
      {note ? <Text style={[styles.note, { color: colors.textTertiary }]}>{note}</Text> : null}
    </View>
  )
}

/** Every field the person needs to judge the request. Nothing here is the secret. */
export default function RequestDetails({ descriptor: d }: Props) {
  const { colors } = useTheme()
  const requester = d.requester.label ? `${d.requester.user} (${d.requester.label})` : d.requester.user

  return (
    <View style={styles.container}>
      {d.kind !== 'reveal' ? (
        <View style={[styles.commandBox, { backgroundColor: colors.panelAlt, borderColor: colors.border }]}>
          <Text style={[styles.label, { color: colors.textTertiary }]}>
            {d.kind === 'sudo' ? 'Runs with sudo' : 'Runs with the secret on stdin'}
          </Text>
          <Text style={[styles.command, { color: colors.text }]} selectable>
            {d.argv.map(shellQuote).join(' ')}
          </Text>
          {d.executable ? (
            <Text style={[styles.note, { color: colors.textTertiary }]} selectable>
              {d.executable}
              {d.executableSha256 ? `  ·  sha256 ${d.executableSha256.slice(0, 12)}…` : ''}
            </Text>
          ) : null}
        </View>
      ) : null}

      <Row label="Reason" value={d.reason || '(none given)'} note="As stated by the program. Not verified." />
      <Row label="Folder" value={d.cwd} mono />
      <Row label="Asked by" value={requester} note="As reported by the program. Not verified." />
      <Row label="Runs as" value={`${d.runAs} on ${d.host}`} />
      <Row label="Secret name" value={d.name} mono />
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    gap: spacing[3],
  },
  commandBox: {
    borderWidth: 1,
    borderRadius: borderRadius.lg,
    padding: spacing[3],
    gap: spacing[1],
  },
  command: {
    ...typeStyles.mono,
    fontSize: 13,
  },
  row: {
    gap: 2,
  },
  label: {
    ...typeStyles.meta,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  value: {
    ...typeStyles.body,
  },
  mono: {
    ...typeStyles.mono,
    fontSize: 13,
  },
  note: {
    ...typeStyles.meta,
    fontSize: 11,
  },
})
