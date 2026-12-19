import React from 'react'
import { StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native'
import { borderRadius, spacing } from '@pocketdev/shared/theme'
import type { SecretRequestKind } from '@pocketdev/shared/types'
import { useTheme } from '../../contexts/ThemeContext'
import { typeStyles } from '../../theme/typography'

type Props = {
  kind: SecretRequestKind
  title: string
  value: string
  onChangeValue: (value: string) => void
  remember: boolean
  onChangeRemember: (remember: boolean) => void
  /** A value for this secret is already remembered on this phone. */
  hasRemembered: boolean
  onForgetRemembered: () => void
  /** The server's sudo password is saved on this phone (kind sudo only). */
  hasSudoPassword: boolean
  onUseSudoPassword: () => void
  editable: boolean
}

export default function SecretInputSection({
  kind,
  title,
  value,
  onChangeValue,
  remember,
  onChangeRemember,
  hasRemembered,
  onForgetRemembered,
  hasSudoPassword,
  onUseSudoPassword,
  editable,
}: Props) {
  const { colors } = useTheme()

  return (
    <View style={styles.container}>
      <Text style={[styles.title, { color: colors.text }]}>{title}</Text>

      {kind === 'reveal' ? (
        <View style={[styles.warning, { borderColor: colors.accentRed, backgroundColor: colors.errorBackground }]}>
          <Text style={[styles.warningText, { color: colors.text }]}>
            The program will see this value. Only use this for one-time codes, never for a password or key you reuse.
          </Text>
        </View>
      ) : null}

      <TextInput
        style={[styles.input, { backgroundColor: colors.background, color: colors.text, borderColor: colors.border }]}
        value={value}
        onChangeText={onChangeValue}
        placeholder={kind === 'reveal' ? 'Code' : 'Secret'}
        placeholderTextColor={colors.textTertiary}
        secureTextEntry={kind !== 'reveal'}
        textContentType={kind === 'reveal' ? 'oneTimeCode' : 'password'}
        autoComplete={kind === 'reveal' ? 'one-time-code' : 'password'}
        autoCapitalize="none"
        autoCorrect={false}
        editable={editable}
        accessibilityLabel={title}
      />

      {kind === 'sudo' && hasSudoPassword ? (
        <TouchableOpacity onPress={onUseSudoPassword} disabled={!editable} hitSlop={6}>
          <Text style={[styles.link, { color: colors.primary }]}>Use the sudo password saved for this server</Text>
        </TouchableOpacity>
      ) : null}

      {kind !== 'reveal' ? (
        <View style={styles.rememberRow}>
          <View style={styles.rememberText}>
            <Text style={[typeStyles.bodySmall, { color: colors.text }]}>Remember on this phone</Text>
            <Text style={[typeStyles.meta, { color: colors.textTertiary }]}>
              Kept in this phone's Keychain. Each approval still needs Face ID.
            </Text>
          </View>
          <Switch value={remember} onValueChange={onChangeRemember} disabled={!editable} />
        </View>
      ) : null}

      {hasRemembered ? (
        <TouchableOpacity onPress={onForgetRemembered} disabled={!editable} hitSlop={6}>
          <Text style={[styles.link, { color: colors.accentRed }]}>Forget the remembered value</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    gap: spacing[2],
  },
  title: {
    ...typeStyles.bodyStrong,
  },
  input: {
    ...typeStyles.body,
    borderWidth: 2,
    borderRadius: borderRadius.lg,
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[3],
  },
  warning: {
    borderWidth: 2,
    borderRadius: borderRadius.lg,
    padding: spacing[3],
  },
  warningText: {
    ...typeStyles.bodySmall,
    fontWeight: '600',
  },
  link: {
    ...typeStyles.bodySmall,
    fontWeight: '600',
  },
  rememberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[3],
  },
  rememberText: {
    flex: 1,
    gap: 2,
  },
})
