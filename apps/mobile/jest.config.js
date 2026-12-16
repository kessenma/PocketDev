/* eslint-env node */
/* eslint-disable @react-native/no-deep-imports */
const reactNativePreset = require('@react-native/jest-preset')

module.exports = {
  ...reactNativePreset,
  setupFiles: ['<rootDir>/jest.setup.js'],
  transformIgnorePatterns: [
    'node_modules/(?!.pnpm|((jest-)?react-native|@react-native(-community)?|react-native-device-info|react-native-mmkv|@react-navigation|@noble)/)',
    '<rootDir>/../../node_modules/.pnpm/(?!(react-native|@react-native\\+community|react-native-device-info|react-native-mmkv|@react-native|@react-navigation\\+|@noble\\+)@?)',
  ],
  // The shared package only exports ESM ("import" condition), which jest's resolver skips.
  // Point the crypto entry at its build so tests run the real signing code.
  moduleNameMapper: {
    ...(reactNativePreset.moduleNameMapper ?? {}),
    '^@pocketdev/shared/crypto$': '<rootDir>/../../packages/shared/dist/crypto/index.js',
  },
}
