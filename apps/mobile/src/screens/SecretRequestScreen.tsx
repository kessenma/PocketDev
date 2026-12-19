import React from 'react'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import { useTheme } from '../contexts/ThemeContext'
import AdaptiveShell from '../components/layout/AdaptiveShell'
import SecretRequestView from '../components/secrets/SecretRequestView'
import type { RootStackParamList } from '../navigation/types'

type Props = NativeStackScreenProps<RootStackParamList, 'SecretRequest'>

export default function SecretRequestScreen({ route, navigation }: Props) {
  const { colors } = useTheme()

  return (
    <AdaptiveShell style={{ backgroundColor: colors.background }} maxWidth={720}>
      <SecretRequestView
        requestId={route.params.requestId}
        onClose={() => navigation.goBack()}
        onOpenPairing={() => navigation.navigate('VaultPairing')}
      />
    </AdaptiveShell>
  )
}
