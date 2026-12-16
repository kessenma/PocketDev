import { Elysia } from 'elysia'
import { hasDevices } from '../services/auth/setup.ts'

export const healthRoutes = new Elysia()
  .get('/health', () => ({
    status: 'ok',
    paired: hasDevices(),
    uptime: process.uptime(),
    // Auth header versions this agent verifies (see @pocketdev/shared/crypto auth-token).
    // The app sends v2 only to agents that list it; older agents omit the field.
    auth_versions: [1, 2],
  }))
