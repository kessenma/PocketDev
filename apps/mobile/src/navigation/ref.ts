import { createNavigationContainerRef } from '@react-navigation/native'
import type { RootStackParamList } from './types'

export const navigationRef = createNavigationContainerRef<RootStackParamList>()

type Intent = { name: keyof RootStackParamList; params?: object }

let pendingIntent: Intent | null = null

/**
 * Navigate now, or as soon as the navigator is ready. A push tapped while the app was
 * closed arrives before NavigationContainer mounts; App.tsx calls flushPendingNavigation()
 * from onReady so that tap isn't dropped.
 */
export function navigateWhenReady<N extends keyof RootStackParamList>(
  name: N,
  ...params: undefined extends RootStackParamList[N] ? [RootStackParamList[N]?] : [RootStackParamList[N]]
) {
  const intent: Intent = { name, params: params[0] as object | undefined }
  if (navigationRef.isReady()) {
    run(intent)
  } else {
    pendingIntent = intent
  }
}

export function flushPendingNavigation() {
  if (!pendingIntent || !navigationRef.isReady()) return
  const intent = pendingIntent
  pendingIntent = null
  run(intent)
}

function run(intent: Intent) {
  // The param list is checked at the navigateWhenReady() call site.
  ;(navigationRef.navigate as (name: string, params?: object) => void)(intent.name, intent.params)
}
