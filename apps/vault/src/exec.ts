import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { sha256Hex } from '@pocketdev/shared/crypto'
import type { SecretRequestKind } from '@pocketdev/shared/types'
import type { VaultConfig } from './config.ts'

/**
 * The vault runs as its own user and usually can't read the developer's home
 * directory. So everything that touches the developer's files (reading the
 * executable, entering the working directory) runs as `runAs` through the
 * sudoers rule the installer adds. In tests and dev (`sameUser`), the same
 * commands run directly.
 */

/** Wrap a command so it runs as `runAs` with a minimal environment. */
function asRunAs(cfg: VaultConfig, env: string[], command: string[]): string[] {
  if (cfg.sameUser) return command
  return [cfg.sudoPath, '-n', '-u', cfg.runAs, '--', '/usr/bin/env', '-i', ...env, ...command]
}

// Prints the resolved path on the first line, then the file's bytes.
const INSPECT_SCRIPT = `
cd -- "$2" 2>/dev/null || { echo "cwd $2 is not a directory you can enter" >&2; exit 3; }
p=$(readlink -f -- "$1" 2>/dev/null || printf '%s' "$1")
[ -f "$p" ] && [ -x "$p" ] || { echo "$1 is not an executable file" >&2; exit 2; }
printf '%s\\n' "$p"
exec cat -- "$p"
`

export interface InspectedExecutable {
  /** Real path, symlinks resolved. */
  path: string
  sha256: string
  bytes: Uint8Array
}

/**
 * Read the executable the request names, as `runAs`, and check `cwd` is usable.
 * The `secret` command resolves bare names with the caller's PATH, so argv[0]
 * must already be absolute here.
 */
export async function inspectExecutable(argv0: string, cwd: string, cfg: VaultConfig): Promise<InspectedExecutable> {
  if (!isAbsolute(argv0)) throw new Error(`command must be an absolute path, got "${argv0}"`)
  if (argv0.includes('\n') || cwd.includes('\n')) throw new Error('paths may not contain newlines')
  const cmd = asRunAs(cfg, ['PATH=/usr/bin:/bin'], ['/bin/sh', '-c', INSPECT_SCRIPT, 'pocketdev-vault', argv0, cwd])
  const proc = Bun.spawn(cmd, { cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited])
  if (proc.exitCode !== 0) {
    const msg = err.trim().split('\n').pop()
    throw new Error(msg || `couldn't read ${argv0} as ${cfg.runAs} (exit ${proc.exitCode})`)
  }
  const all = new Uint8Array(out)
  const nl = all.indexOf(0x0a)
  if (nl <= 0) throw new Error(`couldn't read ${argv0}`)
  const bytes = all.slice(nl + 1)
  if (bytes.length > cfg.maxExecutableBytes) throw new Error(`${argv0} is too large`)
  return { path: new TextDecoder().decode(all.slice(0, nl)), sha256: sha256Hex(bytes), bytes }
}

/**
 * Write the bytes that were hashed into exec/<requestId>/ (vault-owned, 0755).
 * The approved command runs this copy, so changing the original after the
 * request has no effect.
 */
export function stageExecutable(requestId: string, inspected: InspectedExecutable, cfg: VaultConfig): { path: string; cleanup: () => void } {
  const dir = join(cfg.execDir, requestId)
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  chmodSync(dir, 0o755)
  const dest = join(dir, basename(inspected.path))
  writeFileSync(dest, inspected.bytes, { mode: 0o755 })
  chmodSync(dest, 0o755)
  return { path: dest, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Remove copies left behind by a previous run (the vault crashed or was killed). */
export function clearStaged(cfg: VaultConfig): void {
  rmSync(cfg.execDir, { recursive: true, force: true })
  mkdirSync(cfg.execDir, { recursive: true, mode: 0o755 })
  chmodSync(cfg.execDir, 0o755)
}

export interface RunOptions {
  kind: Exclude<SecretRequestKind, 'reveal'>
  /** The staged copy. */
  executable: string
  argv: string[]
  cwd: string
  secret: string
  onStdout: (chunk: Uint8Array) => void
  onStderr: (chunk: Uint8Array) => void
  signal?: AbortSignal
}

// Enter the working directory as runAs, then exec the command.
const TRAMPOLINE = 'cd -- "$1" || exit 126; shift; exec "$@"'

/** The argv the vault actually spawns. Exported for tests. */
export function buildCommand(opts: Pick<RunOptions, 'kind' | 'executable' | 'argv' | 'cwd'>, cfg: VaultConfig): string[] {
  const target = [opts.executable, ...opts.argv.slice(1)]
  // `-k` makes sudo ignore cached credentials, so it always reads the password from stdin
  // instead of passing it through to the command.
  const command = opts.kind === 'sudo' ? [cfg.sudoPath, '-k', '-S', '-p', '', '--', ...target] : target
  const env = [
    `HOME=${cfg.runAsHome}`,
    `USER=${cfg.runAs}`,
    `LOGNAME=${cfg.runAs}`,
    `PATH=${cfg.commandPath}`,
    `LANG=${process.env.LANG ?? 'en_US.UTF-8'}`,
    'TERM=dumb',
  ]
  return asRunAs(cfg, env, ['/bin/sh', '-c', TRAMPOLINE, 'pocketdev-vault', opts.cwd, ...command])
}

/** Run the approved command with the secret on stdin. Resolves with the exit status. */
export async function runApproved(opts: RunOptions, cfg: VaultConfig): Promise<{ code: number | null; signal: string | null }> {
  const cmd = buildCommand(opts, cfg)
  const env = cfg.sameUser
    ? { HOME: cfg.runAsHome, USER: cfg.runAs, PATH: cfg.commandPath, LANG: process.env.LANG ?? 'en_US.UTF-8', TERM: 'dumb' }
    : { PATH: '/usr/bin:/bin' }
  const proc = Bun.spawn(cmd, { cwd: '/', env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })

  const kill = () => proc.kill('SIGTERM')
  opts.signal?.addEventListener('abort', kill, { once: true })
  const timer = setTimeout(kill, cfg.maxRuntimeMs)

  try {
    proc.stdin.write(opts.secret + '\n')
    await proc.stdin.end()
  } catch {
    // The command exited without reading stdin; its exit status says what happened.
  }

  const pump = async (stream: ReadableStream<Uint8Array>, emit: (c: Uint8Array) => void) => {
    for await (const chunk of stream) emit(chunk)
  }
  await Promise.all([pump(proc.stdout, opts.onStdout), pump(proc.stderr, opts.onStderr), proc.exited])
  clearTimeout(timer)
  opts.signal?.removeEventListener('abort', kill)
  return { code: proc.exitCode, signal: proc.signalCode ?? null }
}
