import { navigateWhenReady } from './ref'

/**
 * Route a tapped push. The agent puts only ids in push data (the relay and Apple can read
 * it); the screen fetches the details over the authenticated API.
 */
export function routeNotificationData(data: Record<string, unknown> | undefined) {
  if (!data) return
  if (data.type === 'secret_request' && typeof data.requestId === 'string' && data.requestId) {
    navigateWhenReady('SecretRequest', { requestId: data.requestId })
    return
  }
  if (typeof data.taskId === 'string' && data.taskId) {
    navigateWhenReady('TaskDetail', { taskId: data.taskId })
  }
}
