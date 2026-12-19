jest.mock('../services/api', () => ({
  fetchSecretRequests: jest.fn(),
  fetchSecretRequest: jest.fn(),
  fetchVaultStatus: jest.fn(),
  postSecretResponse: jest.fn(),
}))

jest.mock('./connection', () => ({
  useConnectionStore: { getState: () => ({ server: { ip: '100.64.0.1', port: 4387, deviceId: 'd1', secure: true } }) },
}))

const api = require('../services/api')
const { selectPendingRequests, serverKeyFor, useSecretsStore } = require('./secrets')

function record(id, overrides = {}) {
  return {
    descriptor: { id, kind: 'run', name: 'k', argv: ['x'], createdAt: 1, expiresAt: Date.now() + 60_000 },
    hash: 'h',
    vaultSignature: 's',
    status: 'pending',
    resolvedAt: null,
    detail: null,
    ...overrides,
  }
}

beforeEach(() => {
  useSecretsStore.getState().reset()
  jest.clearAllMocks()
})

test('fetchAll replaces the list; a failing agent keeps what is there', async () => {
  api.fetchSecretRequests.mockResolvedValueOnce([record('sr_a'), record('sr_b')])
  await useSecretsStore.getState().fetchAll()
  expect([...useSecretsStore.getState().requests.keys()]).toEqual(['sr_a', 'sr_b'])

  api.fetchSecretRequests.mockRejectedValueOnce(new Error('404'))
  await useSecretsStore.getState().fetchAll()
  expect(useSecretsStore.getState().requests.size).toBe(2)
})

test('WebSocket events add and resolve requests', () => {
  const store = useSecretsStore.getState()
  store.handleRequested({ request: record('sr_a') })
  store.handleResolved({ id: 'sr_a', status: 'expired', detail: null })
  store.handleResolved({ id: 'sr_unknown', status: 'denied', detail: null })
  const r = useSecretsStore.getState().requests.get('sr_a')
  expect(r.status).toBe('expired')
  expect(r.resolvedAt).not.toBeNull()
  expect(useSecretsStore.getState().requests.has('sr_unknown')).toBe(false)
})

test('respond posts the approval and records the outcome', async () => {
  useSecretsStore.getState().handleRequested({ request: record('sr_a') })
  api.postSecretResponse.mockResolvedValueOnce({ status: 'approved', detail: 'exit 0' })
  const approval = { v: 1, requestId: 'sr_a', decision: 'approve' }
  const result = await useSecretsStore.getState().respond(approval)
  expect(api.postSecretResponse).toHaveBeenCalledWith('100.64.0.1', 4387, approval)
  expect(result).toEqual({ status: 'approved', detail: 'exit 0' })
  expect(useSecretsStore.getState().requests.get('sr_a')).toMatchObject({ status: 'approved', detail: 'exit 0' })
})

test('selectPendingRequests keeps live pending requests, newest first', () => {
  const now = Date.now()
  const requests = new Map([
    ['old', record('old', { descriptor: { ...record('old').descriptor, createdAt: 1 } })],
    ['new', record('new', { descriptor: { ...record('new').descriptor, createdAt: 2 } })],
    ['done', record('done', { status: 'approved' })],
    ['stale', record('stale', { descriptor: { ...record('stale').descriptor, expiresAt: now - 1 } })],
  ])
  expect(selectPendingRequests({ requests }, now).map((r) => r.descriptor.id)).toEqual(['new', 'old'])
})

test('serverKeyFor uses the server address', () => {
  expect(serverKeyFor({ ip: 'mini.tailnet.ts.net' })).toBe('mini.tailnet.ts.net')
})
