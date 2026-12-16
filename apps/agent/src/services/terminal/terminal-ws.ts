import { Elysia } from 'elysia'
import { verifyRequestOnce } from '../auth/auth.ts'
import { createTerminalSession, type TerminalSession } from './terminal.ts'

// ─── Debug log ring buffer ──────────────────────────────
const MAX_DEBUG_ENTRIES = 100
const debugLog: Array<{ ts: string; msg: string }> = []

function dbg(msg: string) {
  debugLog.push({ ts: new Date().toISOString(), msg })
  if (debugLog.length > MAX_DEBUG_ENTRIES) debugLog.shift()
  console.log(msg)
}

export function getTerminalDebugLog() {
  return [...debugLog]
}

/** Authenticate the upgrade request (verified once per request: see verifyRequestOnce) */
async function authenticate(request: Request): Promise<string | null> {
  if (process.env.POCKETDEV_DEV_MODE === '1') return 'dev-device'
  const result = await verifyRequestOnce(request)
  if (!result.ok) {
    dbg(`[terminal-ws] Auth rejected (${result.reason}) deviceId=${result.deviceId ?? 'unknown'}`)
    return null
  }
  dbg(`[terminal-ws] Authenticated device: ${result.deviceId}`)
  return result.deviceId
}

/** Elysia WebSocket plugin for interactive terminal */
export const terminalWsRoutes = new Elysia()
  .ws('/ws/terminal', {
    async beforeHandle({ request }) {
      const deviceId = await authenticate(request)
      if (!deviceId) {
        throw new Error('Unauthorized')
      }
    },
    open(ws) {
      const sessionId = crypto.randomUUID()
      const session = createTerminalSession(
        sessionId,
        (data) => {
          // Send raw terminal output
          ws.send(JSON.stringify({ type: 'terminal.output', data }))
        },
        (exitCode) => {
          ws.send(JSON.stringify({ type: 'terminal.exited', exitCode }))
          ws.close()
        },
      )

      ;(ws.data as { sessionId?: string; session?: TerminalSession }).sessionId = sessionId
      ;(ws.data as { sessionId?: string; session?: TerminalSession }).session = session
      ws.send(JSON.stringify({ type: 'terminal.ready', sessionId }))
      dbg(`[terminal-ws] Session started: ${sessionId}`)
    },
    message(ws, raw) {
      try {
        const msg = typeof raw === 'string' ? JSON.parse(raw) : raw as {
          type: string
          sessionId?: string
          data?: string
          cols?: number
          rows?: number
        }
        const wsData = ws.data as { sessionId?: string; session?: TerminalSession }
        const session = wsData.session
        if (!session) {
          dbg('[terminal-ws] Message received but no session')
          return
        }
        if (msg.type !== 'ping' && msg.sessionId !== wsData.sessionId) {
          dbg('[terminal-ws] Message rejected due to missing or mismatched session id')
          return
        }

        switch (msg.type) {
          case 'terminal.input':
            if (msg.data) {
              dbg('[terminal-ws] input: ' + msg.data.slice(0, 80).replace(/\n/g, '\\n'))
              session.send(msg.data)
            }
            break

          case 'terminal.resize':
            if (msg.cols && msg.rows) {
              session.resize(msg.cols, msg.rows)
            }
            break

          case 'ping':
            ws.send(JSON.stringify({ type: 'pong' }))
            break
        }
      } catch (err) {
        dbg(`[terminal-ws] Message error: ${err}`)
      }
    },
    close(ws) {
      const session = (ws.data as { session?: TerminalSession }).session
      if (session) {
        session.kill()
        dbg(`[terminal-ws] Session ended: ${session.id}`)
      }
    },
  })
