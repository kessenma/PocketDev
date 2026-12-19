# Vault (`apps/vault`)

`pocketdev-vault` lets programs on a paired server ask for secrets. The person approves on their phone, and the program uses the secret without seeing it. Design and status: `docs/secrets/STATUS.md`.

It runs as its own OS user (`_pocketdevvault` on macOS, `pocketdev-vault` on Linux), installed by `scripts/vault/install.sh`. Approved commands run as the developer account (`POCKETDEV_VAULT_RUN_AS`) through a sudoers rule.

## Files

| File | What |
|---|---|
| `src/main.ts` | Entry point: `serve`, `pair`, `keys`, `unpair`, `secret …`, `version` |
| `src/config.ts` | Paths (root `/var/db/pocketdev-vault` or `/var/lib/pocketdev-vault`), limits, env |
| `src/server.ts` | Two HTTP servers on unix sockets: public `run/vault.sock` (0666) and admin `data/admin.sock` (0600) |
| `src/requests.ts` | `RequestManager`: validates and signs requests, waits for answers, checks approvals |
| `src/pairing.ts` | One-time pairing offers (admin socket) and completion (public socket, HMAC-checked) |
| `src/exec.ts` | Reads the executable as the run-as user, stages a copy, runs it with the secret on stdin |
| `src/store.ts` | Keys, paired phones and the audit log, in `data/` (0700) |
| `src/cli/secret.ts` | The `secret` command (untrusted; runs as the caller) |
| `src/cli/admin.ts` | `pair` (prints the QR code), `keys`, `unpair` |
| `skill/SKILL.md` | Agent skill that teaches Hermes, Claude Code and Codex to use `secret` |

The wire types and crypto are shared with the agent and the phone: `packages/shared/src/types/secrets.ts` and `packages/shared/src/crypto/secrets.ts`.

## Socket API

**Public socket:**

| Method and path | Purpose |
|---|---|
| `GET /v1/info` | Vault keys, host, run-as user, paired phones |
| `GET /v1/pending?since=&wait=` | Long poll for the agent |
| `POST /v1/run` | The `secret` command; NDJSON stream of `VaultRunEvent` |
| `POST /v1/requests/:id/respond` | The phone's `SecretApproval`, relayed by the agent |
| `POST /v1/pair` | The phone's `VaultPairRequest`, relayed by the agent |

**Admin socket:**

| Method and path | Purpose |
|---|---|
| `POST /v1/admin/pairing` | Create a pairing offer |
| `GET /v1/admin/keys` | List paired phones |
| `DELETE /v1/admin/keys/:id` | Unpair a phone |

## Rules that keep it safe

- Never trust anything on the public socket. An approval counts only with a valid P-256 signature from a paired phone over the exact request hash, decision and sealed secret.
- Pairing secrets come only from the admin socket.
- Never log, audit or return a secret, apart from the `reveal` kind, which exists to show it.
- Anything that touches the developer's files runs as the run-as user (`exec.ts`). The vault user can't read their home directory.
- The binary must stay root-owned (`/usr/local/libexec`). If the developer account could replace it, every protection would be gone.

## Commands

```sh
pnpm --filter @pocketdev/vault test          # bun test
pnpm --filter @pocketdev/vault check-types
pnpm --filter @pocketdev/vault build         # dist/pocketdev-vault, re-signed ad hoc on macOS
pnpm --filter @pocketdev/vault build:linux-x64

# Local dev without a separate user:
POCKETDEV_VAULT_ROOT=/tmp/pdv POCKETDEV_VAULT_ALLOW_SAME_USER=1 bun src/main.ts serve
POCKETDEV_VAULT_ROOT=/tmp/pdv bun src/main.ts pair
```
