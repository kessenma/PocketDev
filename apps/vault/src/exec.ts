import { chmodSync, copyFileSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { sha256Hex } from '@pocketdev/shared/crypto'
import type { SecretRequestKind } from '@pocketdev/shared/types'
import type { VaultConfig } from './config.ts'

export interface ResolvedExecutable {
  /** Real path, symlinks resolved. */
  path: string
  sha256: string
}

/**
 * Resolve the executable the request names. The `secret` command resolves bare
 * names with the caller's PATH, so argv[0] must already be absolute here.
 */
export async function resolveExecutable(argv0: string, cfg: VaultConfig): Promise<ResolvedExecutable> {
  if (!isAbsolute(argv0)) throw new Error(`command must be an absolute path, got "${argv0}"`)
  const path = realpathSync(argv0)
  const st = statSync(path)
  if (!st.isFile()) throw new Error(`${path} is not a file`)
  if ((st.mode & 0o111) === 0) throw new Error(`${path} is not executable`)
  if (st.size > cfg.maxExecutableBytes) throw new Error(`${path} is too large to copy`)
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer())
  return { path, sha256: sha256Hex(bytes) }
}

/**
 * Copy the approved executable into exec/<requestId>/ (vault-owned, 0755), so the
 * requester can't swap it between approval and exec. Re-hashes the source and
 * refuses if it changed since the request was made.
 */
export async function stageExecutable(
  requestId: string,
  resolved: ResolvedExecutable,
  cfg: VaultConfig,
): Promise<{ path: string; cleanup: () => void }> {
  const dir = join(cfg.execDir, requestId)
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  chmodSync(dir, 0o755)
  const dest = join(dir, basename(resolved.path))
  copyFileSync(resolved.path, dest)
  chmodSync(dest, 0o755)
  const copied = sha256Hex(new Uint8Array(await Bun.file(dest).arrayBuffer()))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  if (copied !== resolved.sha256) {
    cleanup()
    throw new Error(`${resolved.path} changed after the request was made; refusing to run it`)
  }
  return { path: dest, cleanup }
}

export interface RunOptions {
  kind: Exclude<SecretRequestKind, 'reveal'>
  executable: string
  argv: string[]
  cwd: string
  secret: string
  onStdout: (chunk: Uint8Array) => void
  onStderr: (chunk: Uint8Array) => void
  signal?: AbortSignal
}

/** The argv the vault actually spawns. Exported for tests. */
export function buildCommand(opts: Pick<RunOptions, 'kind' | 'executable' | 'argv'>, cfg: VaultConfig): string[] {
  const target = [opts.executable, ...opts.argv.slice(1)]
  // `-k` makes sudo ignore cached credentials, so it always reads the password from stdin
  // instead of passing it through to the command.
  const command = opts.kind === 'sudo' ? [cfg.sudoPath, '-k', '-S', '-p', '', '--', ...target] : target
  if (cfg.sameUser) return command
  const env = [
    `HOME=${cfg.runAsHome}`,
    `USER=${cfg.runAs}`,
    `LOGNAME=${cfg.runAs}`,
    `PATH=${cfg.commandPath}`,
    `LANG=${process.env.LANG ?? 'en_US.UTF-8'}`,
    'TERM=dumb',
  ]
  return [cfg.sudoPath, '-n', '-u', cfg.runAs, '--', '/usr/bin/env', '-i', ...env, ...command]
}

/** Run the approved command with the secret on stdin. Resolves with the exit status. */
export async function runApproved(opts: RunOptions, cfg: VaultConfig): Promise<{ code: number | null; signal: string | null }> {
  const cmd = buildCommand(opts, cfg)
  const env = cfg.sameUser
    ? { HOME: cfg.runAsHome, USER: cfg.runAs, PATH: cfg.commandPath, LANG: process.env.LANG ?? 'en_US.UTF-8', TERM: 'dumb' }
    : { PATH: '/usr/bin:/bin' }
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })

  const kill = () => proc.kill('SIGTERM')
  opts.signal?.addEventListener('abort', kill, { once: true })
  const timer = setTimeout(kill, cfg.maxRuntimeMs)

  proc.stdin.write(opts.secret + '\n')
  await proc.stdin.end()

  const pump = async (stream: ReadableStream<Uint8Array>, emit: (c: Uint8Array) => void) => {
    for await (const chunk of stream) emit(chunk)
  }
  await Promise.all([pump(proc.stdout, opts.onStdout), pump(proc.stderr, opts.onStderr), proc.exited])
  clearTimeout(timer)
  opts.signal?.removeEventListener('abort', kill)
  return { code: proc.exitCode, signal: proc.signalCode ?? null }
}
