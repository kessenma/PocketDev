import React from 'react'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import { useTheme } from '../contexts/ThemeContext'
import AdaptiveShell from '../components/layout/AdaptiveShell'
import VaultPairingView from '../components/secrets/VaultPairingView'
import type { RootStackParamList } from '../navigation/types'

type Props = NativeStackScreenProps<RootStackParamList, 'VaultPairing'>

export default function VaultPairingScreen({ navigation }: Props) {
  const { colors } = useTheme()

  return (
    <AdaptiveShell style={{ backgroundColor: colors.background }} maxWidth={720}>
      <VaultPairingView onDone={() => navigation.goBack()} />
    </AdaptiveShell>
  )
}
