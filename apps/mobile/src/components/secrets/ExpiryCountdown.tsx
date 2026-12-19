import React, { useEffect, useState } from 'react'
import { Text, type StyleProp, type TextStyle } from 'react-native'
import { useTheme } from '../../contexts/ThemeContext'
import { typeStyles } from '../../theme/typography'

type Props = {
  expiresAt: number
  style?: StyleProp<TextStyle>
  onExpire?: () => void
}

export function formatRemaining(ms: number): string {
  if (ms <= 0) return 'Expired'
  const total = Math.ceil(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `Expires in ${m}:${String(s).padStart(2, '0')}`
}

export default function ExpiryCountdown({ expiresAt, style, onExpire }: Props) {
  const { colors } = useTheme()
  const [now, setNow] = useState(() => Date.now())
  const remaining = expiresAt - now

  useEffect(() => {
    if (remaining <= 0) {
      onExpire?.()
      return
    }
    const timer = setTimeout(() => setNow(Date.now()), 1000)
    return () => clearTimeout(timer)
  }, [now, remaining, onExpire])

  const color = remaining <= 30_000 ? colors.accentRed : colors.textSecondary
  return <Text style={[typeStyles.meta, { color }, style]}>{formatRemaining(remaining)}</Text>
}
