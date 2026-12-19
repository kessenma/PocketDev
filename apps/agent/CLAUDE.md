# PocketDev Agent

Bun + Elysia server installed on target Linux VPS machines (systemd, `apps/web/install.sh`) or Macs (per-user launchd LaunchAgent, `apps/web/install-macos.sh`). Provides the API that the mobile app and console SPA interact with.

Platform-specific behaviour (service manager restarts, detached upgrade/uninstall scripts, apt vs brew install commands) goes through `src/services/system/platform.ts` — don't call `systemctl`/`systemd-run`/`apt-get` directly from routes. See [docs/macos/README.md](../../docs/macos/README.md).

## Database

SQLite via Drizzle ORM (`drizzle-orm/bun-sqlite`). The database file lives at `$POCKETDEV_DATA_DIR/pocketdev.db` (default: `./data/pocketdev.db`).

### Schema

Schema files are in `src/db/schema/`:
- `devices.ts` — Paired mobile devices (id, public_key, name, platform)
- `server-config.ts` — Key-value config (server keypair, session tokens)
- `tasks.ts` + `task_logs` — Task history and streaming output
- `plans.ts` + `plan_steps` + `plan_questions` + `plan_messages` — Agent plan lifecycle
- `tool-paths.ts` — Detected CLI tools (claude, codex, etc.)
- `admin-accounts.ts` — Web console admin (email + bcrypt password hash)
- `secret-requests.ts` — Secret requests relayed from the vault (descriptor, status; never a secret)

### Migration Workflow

Migrations are managed by `drizzle-kit` and applied automatically on server startup via `migrate()`.

```bash
# After modifying any schema file:
pnpm db:generate    # Generate migration SQL in drizzle/

# Migrations are auto-applied on startup — no manual step needed on the server
```

See [docs/database/agent-migrations.md](../../docs/database/agent-migrations.md) for the full migration guide.

## Key Documentation
<!-- Deep dives for agent internals -->
<!-- docs/agent/task-system.md — Task creation, process spawning, streaming, state machine -->
<!-- docs/agent/terminal.md — PTY allocation, WebSocket streaming, session lifecycle -->
<!-- docs/agent/preview-proxy.md — /preview/* reverse proxy, port auto-detection -->
<!-- docs/agent/cli-providers.md — Claude/Codex/Copilot CLI invocation, capability detection -->
<!-- docs/agent/prerequisites.md — Tool detection system, prerequisites report -->

## Routes

All routes are prefixed with `/PocketDev/`:

- `/PocketDev/health` — Health check
- `/PocketDev/api/console/*` — Console web UI API (setup, login, passcode, status)
- `/PocketDev/api/pair` — Mobile device pairing
- `/PocketDev/api/files/*`, `/api/git/*`, etc. — Authenticated device API
- `/PocketDev/ws` — Task WebSocket
- `/PocketDev/ws/terminal` — Interactive terminal WebSocket
- `/PocketDev/preview/*` — Dev server reverse proxy
- `/PocketDev/*` (catch-all) — Console SPA static files

## Secret Requests

Programs on the server ask for secrets through a separate vault process (its own OS user, `apps/vault`); the person approves on the phone. The agent is an untrusted relay. See [docs/secrets/STATUS.md](../../docs/secrets/STATUS.md).

- `src/services/secrets/vault-client.ts` — HTTP over the vault's unix socket (`POCKETDEV_VAULT_SOCKET`, default `/var/db/pocketdev-vault/run/vault.sock` on macOS, `/var/lib/pocketdev-vault/run/vault.sock` on Linux)
- `src/services/secrets/vault-bridge.ts` — Long-polls the vault, checks the vault signature on each request, stores it, broadcasts `secret.requested`/`secret.resolved`, pushes `{ type: 'secret_request', requestId }` (no details: the push relay can read payloads). Started from `index.ts`; checks for the socket every 30s
- `src/services/secrets/records.ts` — DB row ↔ `SecretRequestRecord`
- `src/routes/secrets.ts` — `/api/secrets/vault`, `/api/secrets/vault/pair`, `/api/secrets/requests[/:id[/respond]]`

## Console SPA

The web console lives at `console/` (a separate Vite + React + shadcn app). It builds to `console/dist/` and is served as static files by the agent. See `console/CLAUDE.md` for full console architecture.

```bash
cd console && pnpm dev    # Dev server for console UI
cd console && pnpm build  # Production build
```

## Build & Bundle

The agent is bundled into a tarball for distribution:

```bash
# From repo root:
pnpm build:agent-bundle
```

This runs `scripts/build-agent-bundle.sh` which:
1. Builds the console SPA (`console/dist/`)
2. Builds the agent (`dist/index.js`)
3. Packages everything + drizzle migrations into `apps/web/public/agent-bundle.tar.gz`
