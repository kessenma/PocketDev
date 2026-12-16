import { afterEach, describe, expect, test } from 'bun:test'
import {
  _setHttpsFrontForTest,
  checkPlainAccess,
  isLoopbackAddress,
  isTailnetAddress,
  plainAccessRefusal,
} from './https-front.ts'

afterEach(() => _setHttpsFrontForTest(undefined))

describe('address classes', () => {
  test('loopback', () => {
    for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) expect(isLoopbackAddress(a)).toBe(true)
    for (const a of ['192.168.1.5', '10.0.0.1', '::ffff:192.168.1.5', '128.0.0.1']) expect(isLoopbackAddress(a)).toBe(false)
  })

  test('tailnet', () => {
    for (const a of ['100.64.0.1', '100.107.188.64', '100.127.255.255', '::ffff:100.100.1.1', 'fd7a:115c:a1e0::2428:bc41']) {
      expect(isTailnetAddress(a)).toBe(true)
    }
    for (const a of ['100.63.255.255', '100.128.0.1', '192.168.1.5', 'fd7a:115c:a1e1::1', '1.100.64.1']) {
      expect(isTailnetAddress(a)).toBe(false)
    }
  })
})

describe('checkPlainAccess', () => {
  test('no HTTPS front: everything allowed (same-Wi-Fi pairing keeps working)', async () => {
    _setHttpsFrontForTest(null)
    expect(await checkPlainAccess('192.168.1.20')).toEqual({ allowed: true })
  })

  test('with an HTTPS front: LAN and public addresses are refused', async () => {
    _setHttpsFrontForTest({ dnsName: 'mini.tail1234.ts.net' })
    expect(await checkPlainAccess('192.168.1.20')).toEqual({ allowed: false, httpsUrl: 'https://mini.tail1234.ts.net' })
    expect(await checkPlainAccess('203.0.113.9')).toMatchObject({ allowed: false })
  })

  test('with an HTTPS front: loopback (the proxy itself) and tailnet peers are allowed', async () => {
    _setHttpsFrontForTest({ dnsName: 'mini.tail1234.ts.net' })
    for (const a of ['127.0.0.1', '::1', '100.101.102.103', 'fd7a:115c:a1e0::1']) {
      expect(await checkPlainAccess(a)).toEqual({ allowed: true })
    }
  })

  test('opt-out env', async () => {
    _setHttpsFrontForTest({ dnsName: 'mini.tail1234.ts.net' })
    expect(await checkPlainAccess('192.168.1.20', { allowPlainLan: true })).toEqual({ allowed: true })
  })
})

describe('plainAccessRefusal', () => {
  const https = 'https://mini.tail1234.ts.net'

  test('browsers are redirected to the same path over HTTPS', () => {
    const res = plainAccessRefusal(
      new Request('http://192.168.1.10:4387/PocketDev/console?x=1', { headers: { accept: 'text/html,*/*' } }),
      https,
    )
    expect(res.status).toBe(308)
    expect(res.headers.get('location')).toBe(`${https}/PocketDev/console?x=1`)
  })

  test('API calls and WebSocket upgrades get a 403 with the HTTPS address', async () => {
    const api = plainAccessRefusal(new Request('http://192.168.1.10:4387/PocketDev/api/tasks'), https)
    expect(api.status).toBe(403)
    expect(await api.json()).toMatchObject({ error: 'https_required', url: https })

    const ws = plainAccessRefusal(
      new Request('http://192.168.1.10:4387/PocketDev/ws', { headers: { upgrade: 'websocket', accept: 'text/html' } }),
      https,
    )
    expect(ws.status).toBe(403)
  })
})
