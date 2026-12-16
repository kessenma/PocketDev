jest.mock('./crypto', () => ({
  signBytes: jest.fn(),
}))

jest.mock('./storage', () => ({
  getServer: jest.fn(),
  getServerAuthVersion: jest.fn(() => null),
  setServerAuthVersion: jest.fn(),
}))

const { buildPocketDevAuthorizationHeader, normalizePairResponse, _forgetAgentAuthVersion } = require('./auth')
const { signBytes } = require('./crypto')
const { authTokenMessageV2 } = require('@pocketdev/shared/crypto')
const { getServer, getServerAuthVersion, setServerAuthVersion } = require('./storage')

describe('normalizePairResponse', () => {
  it('accepts the new camelCase response shape', () => {
    expect(
      normalizePairResponse({
        deviceId: 'device-123',
        serverPublicKey: 'server-pub',
      }),
    ).toEqual({
      deviceId: 'device-123',
      serverPublicKey: 'server-pub',
    })
  })

  it('accepts legacy snake_case response fields', () => {
    expect(
      normalizePairResponse({
        device_id: 'device-123',
        server_public_key: 'server-pub',
      }),
    ).toEqual({
      deviceId: 'device-123',
      serverPublicKey: 'server-pub',
    })
  })

  it('falls back to legacy serverId fields for backward compatibility', () => {
    expect(
      normalizePairResponse({
        server_id: 'device-123',
      }),
    ).toEqual({
      deviceId: 'device-123',
      serverPublicKey: undefined,
    })
  })

  it('throws when the response is missing a device identifier', () => {
    expect(() => normalizePairResponse({})).toThrow('Pairing response missing device ID')
  })
})

describe('buildPocketDevAuthorizationHeader', () => {
  const SERVER = { ip: '127.0.0.1', port: 7429, deviceId: 'device-123', secure: false }
  const decode = (h) => JSON.parse(Buffer.from(h.replace(/^PocketDev\s+/, ''), 'base64').toString())
  const health = (body) => jest.fn().mockResolvedValue({ ok: true, json: async () => body })

  beforeEach(() => {
    getServer.mockReset()
    signBytes.mockReset()
    getServerAuthVersion.mockReset().mockReturnValue(null)
    setServerAuthVersion.mockReset()
    _forgetAgentAuthVersion()
    getServer.mockReturnValue(SERVER)
    signBytes.mockResolvedValue('deadbeef')
  })

  it('v2 for agents that list it: device id, timestamp, random nonce, signature over all three', async () => {
    global.fetch = health({ status: 'ok', auth_versions: [1, 2] })

    const header = await buildPocketDevAuthorizationHeader(1_700_000_000_000)
    expect(header.startsWith('PocketDev ')).toBe(true)
    const payload = decode(header)

    expect(payload).toEqual({
      v: 2,
      deviceId: 'device-123',
      timestamp: 1_700_000_000_000,
      nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
      signature: 'deadbeef',
    })
    expect(Buffer.from(signBytes.mock.calls[0][0])).toEqual(
      Buffer.from(authTokenMessageV2('device-123', 1_700_000_000_000, payload.nonce)),
    )
    expect(global.fetch).toHaveBeenCalledWith('http://127.0.0.1:7429/PocketDev/health', expect.anything())
    expect(setServerAuthVersion).toHaveBeenCalledWith(2)
  })

  it('uses a new nonce for every header, and asks the agent once per session (concurrent callers share it)', async () => {
    global.fetch = health({ auth_versions: [1, 2] })
    const [a, b] = await Promise.all([
      buildPocketDevAuthorizationHeader(1_700_000_000_000),
      buildPocketDevAuthorizationHeader(1_700_000_000_000),
    ])
    await buildPocketDevAuthorizationHeader()
    expect(decode(a).nonce).not.toEqual(decode(b).nonce)
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('v1 for agents from before v2 (no auth_versions in /health)', async () => {
    global.fetch = health({ status: 'ok', paired: true })
    const payload = decode(await buildPocketDevAuthorizationHeader(1_700_000_000_000))
    expect(payload).toEqual({ deviceId: 'device-123', timestamp: 1_700_000_000_000, signature: 'deadbeef' })
    expect(Buffer.from(signBytes.mock.calls[0][0]).toString()).toBe('1700000000000')
  })

  it('agent unreachable: falls back to the last version seen for it, else v1', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'))
    getServerAuthVersion.mockReturnValue(2)
    expect(decode(await buildPocketDevAuthorizationHeader()).v).toBe(2)

    getServerAuthVersion.mockReturnValue(null)
    expect(decode(await buildPocketDevAuthorizationHeader()).v).toBeUndefined()
  })

  it('throws when there is no paired device', async () => {
    getServer.mockReturnValue(null)

    await expect(buildPocketDevAuthorizationHeader()).rejects.toThrow('No paired device found')
  })
})
