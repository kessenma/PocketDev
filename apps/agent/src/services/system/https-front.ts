/**
 * Refuse plain-HTTP requests from the LAN/internet once this agent has an HTTPS front.
 *
 * On macOS the agent often listens on 0.0.0.0 (so same-Wi-Fi pairing works). After
 * Tailscale Serve is turned on (installer --tailscale-serve, or the console's Remote
 * Access card) phones should reach it as https://<machine>.<tailnet>.ts.net, but the
 * plain port stays open on the LAN until the agent is restarted with
 * POCKETDEV_HOST=127.0.0.1 — and on a LAN everything, including terminal input and sudo
 * passwords, travels unencrypted. This closes that gap without a restart.
 *
 * Still allowed when a front exists:
 *   - loopback (Tailscale Serve, Caddy and local tools connect from 127.0.0.1)
 *   - tailnet addresses (100.64.0.0/10, fd7a:115c:a1e0::/48): already WireGuard-encrypted,
 *     and phones paired by tailnet IP before Serve was enabled keep working.
 * Set POCKETDEV_ALLOW_PLAIN_LAN=1 to turn the check off.
 */
import { getTailscaleInfo } from './tailscale.ts'

const REFRESH_MS = 30_000

type Front = { dnsName: string }
let known: Front | null | undefined // undefined: not checked yet
let checkedAt = 0
let inflight: Promise<void> | null = null

async function refresh(): Promise<void> {
  try {
    const ts = await getTailscaleInfo()
    known = ts.running && ts.serveActive && ts.dnsName ? { dnsName: ts.dnsName } : null
  } catch {
    known = null
  }
  checkedAt = Date.now()
}

/** The HTTPS front proxying to this agent, if any. Cached; refreshed in the background. */
export async function getHttpsFront(): Promise<Front | null> {
  const stale = known === undefined || Date.now() - checkedAt > REFRESH_MS
  if (stale) {
    inflight ??= refresh().finally(() => {
      inflight = null
    })
    if (known === undefined) await inflight
  }
  return known ?? null
}

/** Test hook. */
export function _setHttpsFrontForTest(front: Front | null | undefined) {
  known = front
  checkedAt = front === undefined ? 0 : Date.now()
}

function stripMapped(addr: string): string {
  const a = addr.toLowerCase()
  return a.startsWith('::ffff:') && a.includes('.') ? a.slice(7) : a
}

export function isLoopbackAddress(addr: string): boolean {
  const a = stripMapped(addr)
  return a === '::1' || /^127\.\d+\.\d+\.\d+$/.test(a)
}

export function isTailnetAddress(addr: string): boolean {
  const a = stripMapped(addr)
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(a)
  if (m) {
    const second = Number(m[1])
    return second >= 64 && second <= 127 // 100.64.0.0/10
  }
  return a.startsWith('fd7a:115c:a1e0:')
}

export type PlainAccessDecision = { allowed: true } | { allowed: false; httpsUrl: string }

export async function checkPlainAccess(
  remoteAddress: string | null | undefined,
  env: { allowPlainLan?: boolean } = {},
): Promise<PlainAccessDecision> {
  if (env.allowPlainLan || !remoteAddress) return { allowed: true }
  if (isLoopbackAddress(remoteAddress) || isTailnetAddress(remoteAddress)) return { allowed: true }
  const front = await getHttpsFront()
  if (!front) return { allowed: true }
  return { allowed: false, httpsUrl: `https://${front.dnsName}` }
}

/** The response for a refused request: a redirect for browsers, JSON for the app. */
export function plainAccessRefusal(request: Request, httpsUrl: string): Response {
  const url = new URL(request.url)
  const wantsHtml = request.method === 'GET'
    && !request.headers.get('upgrade')
    && (request.headers.get('accept') ?? '').includes('text/html')
  if (wantsHtml) {
    return new Response(null, { status: 308, headers: { Location: `${httpsUrl}${url.pathname}${url.search}` } })
  }
  return Response.json(
    {
      error: 'https_required',
      message: `This agent only accepts encrypted connections from this network. Use ${httpsUrl} (re-pair from the console if your app was paired with a local address).`,
      url: httpsUrl,
    },
    { status: 403 },
  )
}
