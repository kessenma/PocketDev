const mockNav = { ready: false, navigate: jest.fn() }

jest.mock('@react-navigation/native', () => ({
  createNavigationContainerRef: () => ({
    isReady: () => mockNav.ready,
    navigate: (...args) => mockNav.navigate(...args),
  }),
}))

const { flushPendingNavigation } = require('./ref')
const { routeNotificationData } = require('./notification-routing')

beforeEach(() => {
  mockNav.ready = false
  mockNav.navigate.mockClear()
})

test('a secret-request push opens the request by id', () => {
  mockNav.ready = true
  routeNotificationData({ type: 'secret_request', requestId: 'sr_1' })
  expect(mockNav.navigate).toHaveBeenCalledWith('SecretRequest', { requestId: 'sr_1' })
})

test('task pushes still open the task', () => {
  mockNav.ready = true
  routeNotificationData({ type: 'permission', taskId: 't1' })
  expect(mockNav.navigate).toHaveBeenCalledWith('TaskDetail', { taskId: 't1' })
})

test('a tap before the navigator is ready is queued, not dropped', () => {
  routeNotificationData({ type: 'secret_request', requestId: 'sr_cold' })
  expect(mockNav.navigate).not.toHaveBeenCalled()
  mockNav.ready = true
  flushPendingNavigation()
  expect(mockNav.navigate).toHaveBeenCalledWith('SecretRequest', { requestId: 'sr_cold' })
  flushPendingNavigation()
  expect(mockNav.navigate).toHaveBeenCalledTimes(1)
})

test('malformed data is ignored', () => {
  mockNav.ready = true
  routeNotificationData(undefined)
  routeNotificationData({ type: 'secret_request' })
  routeNotificationData({ type: 'secret_request', requestId: 42 })
  expect(mockNav.navigate).not.toHaveBeenCalled()
})
