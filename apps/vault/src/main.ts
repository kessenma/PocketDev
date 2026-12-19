import { loadConfig, VERSION } from './config.ts'
import { keysCommand, pairCommand, unpairCommand } from './cli/admin.ts'
import { runSecret } from './cli/secret.ts'
import { startVault } from './server.ts'

const USAGE = `pocketdev-vault ${VERSION}

  pocketdev-vault serve          run the vault (started by launchd/systemd as the vault user)
  sudo pocketdev-vault pair      show a one-time QR code to pair a phone
  sudo pocketdev-vault keys      list paired phones
  sudo pocketdev-vault unpair <id>
  pocketdev-vault secret ...     same as the \`secret\` command (see \`secret help\`)
  pocketdev-vault version
`

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  switch (cmd) {
    case 'serve': {
      const cfg = loadConfig()
      if (cfg.sameUser && process.env.POCKETDEV_VAULT_ALLOW_SAME_USER !== '1') {
        console.error(
          `[vault] refusing to serve: commands would run as the vault's own user (${cfg.runAs}).\n` +
            'Set POCKETDEV_VAULT_RUN_AS to the developer account, or POCKETDEV_VAULT_ALLOW_SAME_USER=1 for local testing.',
        )
        return 78
      }
      const vault = startVault(cfg)
      console.log(`[vault] ${VERSION} listening on ${cfg.publicSocket}; key ${vault.keys.keyId}; commands run as ${cfg.runAs}`)
      const stop = () => {
        vault.stop()
        process.exit(0)
      }
      process.on('SIGTERM', stop)
      process.on('SIGINT', stop)
      await new Promise(() => {})
      return 0
    }
    case 'pair':
      return pairCommand()
    case 'keys':
      return keysCommand()
    case 'unpair':
      return unpairCommand(rest[0])
    case 'secret':
      return runSecret(rest)
    case 'version':
    case '--version':
      console.log(VERSION)
      return 0
    default:
      process.stdout.write(USAGE)
      return cmd && cmd !== 'help' && cmd !== '--help' ? 64 : 0
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(`pocketdev-vault: ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  },
)
