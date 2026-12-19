import { userInfo } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import type { SecretRequestKind, VaultRunEvent, VaultRunRequest } from '@pocketdev/shared/types'
import { formatFingerprint } from '@pocketdev/shared/crypto'
import { defaultPublicSocket } from '../config.ts'

/**
 * `secret`: ask for a secret and use it without seeing it. Runs as the caller and
 * is not trusted by the vault; it only forwards the request and prints output.
 */

export const EXIT = { denied: 77, expired: 78, unavailable: 69, usage: 64, error: 70 } as const

const USAGE = `Usage:
  secret run <name> [options] -- <command> [args...]   run a command with the secret on its stdin
  secret sudo [options] -- <command> [args...]         run a command with sudo; the login password goes to sudo
  secret reveal <name> [options]                       print a one-time value (e.g. a 2FA code) to stdout
  secret status                                        check the vault is running and paired

Options:
  --reason <text>    why you need it; shown on the phone (strongly recommended)
  --label <text>     who is asking, e.g. "hermes: dns agent"; shown on the phone
  --timeout <sec>    how long to wait for an answer (default 300, max 900)

The person approves on their phone with Face ID. For run and sudo you never see
the secret: the vault runs the command and you get its output and exit code.
Exit codes: the command's own, or ${EXIT.denied} denied, ${EXIT.expired} expired, ${EXIT.unavailable} vault unavailable, ${EXIT.usage} usage error.
`

export interface ParsedArgs {
  kind: SecretRequestKind | 'status' | 'help'
  name: string
  command: string[]
  reason: string
  label: string | null
  timeoutMs?: number
}

export function parseArgs(args: string[]): ParsedArgs {
  const [sub, ...rest] = args
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') return { kind: 'help', name: '', command: [], reason: '', label: null }
  if (sub === 'status') return { kind: 'status', name: '', command: [], reason: '', label: null }
  if (sub !== 'run' && sub !== 'sudo' && sub !== 'reveal') throw new UsageError(`unknown command "${sub}"`)

  const dashdash = rest.indexOf('--')
  const opts = dashdash === -1 ? rest : rest.slice(0, dashdash)
  const command = dashdash === -1 ? [] : rest.slice(dashdash + 1)
  const out: ParsedArgs = { kind: sub, name: sub === 'sudo' ? 'sudo' : '', command, reason: '', label: null }
  const positional: string[] = []
  for (let i = 0; i < opts.length; i++) {
    const a = opts[i]!
    const value = () => {
      const v = opts[++i]
      if (v === undefined) throw new UsageError(`${a} needs a value`)
      return v
    }
    if (a === '--reason') out.reason = value()
    else if (a === '--label') out.label = value()
    else if (a === '--timeout') {
      const sec = Number(value())
      if (!Number.isFinite(sec) || sec <= 0) throw new UsageError('--timeout must be a number of seconds')
      out.timeoutMs = Math.round(sec * 1000)
    } else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`)
    else positional.push(a)
  }
  if (sub === 'sudo') {
    if (positional.length) throw new UsageError('secret sudo takes no name')
  } else {
    if (positional.length !== 1) throw new UsageError(`secret ${sub} needs exactly one name`)
    out.name = positional[0]!
  }
  if (sub !== 'reveal' && command.length === 0) throw new UsageError(`secret ${sub} needs a command after --`)
  if (sub === 'reveal' && command.length) throw new UsageError('secret reveal takes no command')
  return out
}

export class UsageError extends Error {}

/** Resolve argv[0] with the caller's PATH, like a shell would. */
export function resolveCommand(argv0: string, cwd: string, path = process.env.PATH ?? ''): string | null {
  if (argv0.includes('/')) return isAbsolute(argv0) ? argv0 : resolve(cwd, argv0)
  return Bun.which(argv0, { PATH: path, cwd })
}

interface Io {
  stdout: (b: Uint8Array | string) => void
  stderr: (s: string) => void
}

const defaultIo: Io = {
  stdout: (b) => void process.stdout.write(b),
  stderr: (s) => void process.stderr.write(s),
}

export async function runSecret(args: string[], io: Io = defaultIo, socket = defaultPublicSocket()): Promise<number> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(args)
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`secret: ${err.message}\n\n${USAGE}`)
      return EXIT.usage
    }
    throw err
  }
  if (parsed.kind === 'help') {
    io.stdout(USAGE)
    return 0
  }
  if (parsed.kind === 'status') return status(io, socket)

  const cwd = process.cwd()
  const argv = [...parsed.command]
  if (argv.length) {
    const resolved = resolveCommand(argv[0]!, cwd)
    if (!resolved) {
      io.stderr(`secret: command not found: ${argv[0]}\n`)
      return 127
    }
    argv[0] = resolved
  }
  const body: VaultRunRequest = {
    kind: parsed.kind,
    name: parsed.name,
    argv,
    cwd,
    reason: parsed.reason,
    label: parsed.label,
    user: userInfo().username,
    timeoutMs: parsed.timeoutMs,
  }

  const abort = new AbortController()
  const onSigint = () => abort.abort()
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigint)
  try {
    let res: Response
    try {
      res = await fetch('http://vault/v1/run', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
        unix: socket,
        signal: abort.signal,
        // The answer can take minutes; don't let fetch give up first.
        timeout: false,
      } as RequestInit)
    } catch (err) {
      io.stderr(`secret: can't reach the vault at ${socket} (${(err as Error).message}). Is pocketdev-vault installed and running?\n`)
      return EXIT.unavailable
    }
    if (!res.ok || !res.body) {
      const msg = await res.json().then((j) => (j as { error?: string }).error ?? res.statusText).catch(() => res.statusText)
      io.stderr(`secret: ${msg}\n`)
      return res.status === 400 ? EXIT.usage : EXIT.error
    }
    return await consume(res.body, io)
  } catch (err) {
    if (abort.signal.aborted) {
      io.stderr('secret: cancelled\n')
      return 130
    }
    throw err
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigint)
  }
}

async function consume(body: ReadableStream<Uint8Array>, io: Io): Promise<number> {
  const decoder = new TextDecoder()
  let buf = ''
  let code: number = EXIT.error
  const handle = (e: VaultRunEvent): number | undefined => {
    switch (e.type) {
      case 'pending': {
        const d = e.request.descriptor
        const mins = Math.round((d.expiresAt - d.createdAt) / 60_000)
        io.stderr(
          `secret: waiting for approval on your phone (${d.kind} "${d.name}", request ${d.id.slice(0, 11)}…, ` +
            `vault ${formatFingerprint(d.vaultKeyId)}, expires in ${mins} min)\n`,
        )
        return
      }
      case 'approved':
        io.stderr('secret: approved\n')
        return
      case 'denied':
        io.stderr('secret: denied on the phone\n')
        return EXIT.denied
      case 'expired':
        io.stderr('secret: no answer before the request expired\n')
        return EXIT.expired
      case 'stdout':
        io.stdout(Buffer.from(e.data, 'base64'))
        return
      case 'stderr':
        io.stderr(Buffer.from(e.data, 'base64').toString())
        return
      case 'secret':
        io.stdout(e.value + '\n')
        return 0
      case 'exit':
        return e.code ?? 128
      case 'error':
        io.stderr(`secret: ${e.message}\n`)
        return EXIT.error
    }
  }
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let event: VaultRunEvent
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      const result = handle(event)
      if (result !== undefined) code = result
    }
  }
  return code
}

async function status(io: Io, socket: string): Promise<number> {
  try {
    const res = await fetch('http://vault/v1/info', { unix: socket } as RequestInit)
    const info = (await res.json()) as import('@pocketdev/shared/types').VaultInfo
    io.stdout(
      `vault ${info.version} on ${info.host}, key ${formatFingerprint(info.vaultKeyId)}\n` +
        `commands run as: ${info.runAs}\n` +
        `paired phones: ${info.pairedKeys.length ? info.pairedKeys.map((k) => k.deviceName).join(', ') : 'none (run `sudo pocketdev-vault pair`)'}\n`,
    )
    return info.pairedKeys.length ? 0 : 1
  } catch (err) {
    io.stderr(`secret: can't reach the vault at ${socket} (${(err as Error).message})\n`)
    return EXIT.unavailable
  }
}
