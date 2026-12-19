import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'

/**
 * Paths and limits. The install script sets the environment for the service;
 * tests point POCKETDEV_VAULT_ROOT at a temp dir and run without a separate user.
 *
 * Layout under the root (created by the install script):
 *   data/   0700 vault user   keys, paired phones, audit log, admin socket
 *   run/    0755 vault user   public socket (the `secret` command and the agent connect here)
 *   exec/   0755 vault user   per-request copies of approved executables
 */

const isMac = process.platform === 'darwin'

export const VERSION = '0.1.0'

export interface VaultConfig {
  root: string
  dataDir: string
  runDir: string
  execDir: string
  publicSocket: string
  adminSocket: string
  /** OS user approved commands run as. */
  runAs: string
  runAsHome: string
  host: string
  /** True when commands can be spawned directly (runAs is the vault's own user: tests, dev). */
  sameUser: boolean
  sudoPath: string
  /** PATH for approved commands. System dirs first, so a user-writable dir can't shadow `curl` and friends. */
  commandPath: string
  defaultTimeoutMs: number
  maxTimeoutMs: number
  maxPending: number
  maxRuntimeMs: number
  maxExecutableBytes: number
  pairingTtlMs: number
}

export function defaultRoot(): string {
  return isMac ? '/var/db/pocketdev-vault' : '/var/lib/pocketdev-vault'
}

/** Where the public socket lives. Shared with the agent and the `secret` command. */
export function defaultPublicSocket(): string {
  return process.env.POCKETDEV_VAULT_SOCKET ?? join(process.env.POCKETDEV_VAULT_ROOT ?? defaultRoot(), 'run', 'vault.sock')
}

export function defaultAdminSocket(): string {
  return join(process.env.POCKETDEV_VAULT_ROOT ?? defaultRoot(), 'data', 'admin.sock')
}

function defaultHome(user: string): string {
  if (user === 'root') return isMac ? '/var/root' : '/root'
  return isMac ? `/Users/${user}` : `/home/${user}`
}

export function loadConfig(env: Record<string, string | undefined> = process.env): VaultConfig {
  const root = env.POCKETDEV_VAULT_ROOT ?? defaultRoot()
  const self = userInfo().username
  const runAs = env.POCKETDEV_VAULT_RUN_AS ?? self
  return {
    root,
    dataDir: join(root, 'data'),
    runDir: join(root, 'run'),
    execDir: join(root, 'exec'),
    publicSocket: env.POCKETDEV_VAULT_SOCKET ?? join(root, 'run', 'vault.sock'),
    adminSocket: join(root, 'data', 'admin.sock'),
    runAs,
    runAsHome: env.POCKETDEV_VAULT_RUN_AS_HOME ?? defaultHome(runAs),
    host: env.POCKETDEV_VAULT_HOST ?? hostname(),
    sameUser: runAs === self,
    sudoPath: '/usr/bin/sudo',
    commandPath: '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/usr/local/sbin' + (isMac ? ':/opt/homebrew/bin:/opt/homebrew/sbin' : ''),
    defaultTimeoutMs: 5 * 60_000,
    maxTimeoutMs: 15 * 60_000,
    maxPending: 20,
    maxRuntimeMs: 30 * 60_000,
    maxExecutableBytes: 256 * 1024 * 1024,
    pairingTtlMs: 5 * 60_000,
  }
}
