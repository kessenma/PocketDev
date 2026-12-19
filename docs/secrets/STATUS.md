# Secret requests: status

_Last updated: 2026-12-19 (evening)_

Programs on a paired server, such as Hermes agents, Claude Code, Codex or plain scripts, can ask for a secret: an API key, the sudo password or a one-time code. You approve on your phone with Face ID. The program can then use the secret for the one command you approved, but it never gets to read it.

This file is the pick-up point if a work session drops. Keep it current.

## Pick up here

- **Worktree:** `~/ws/PocketDev-security` on the MacBook.
- **Branches:**
  - `fix/transport-security` is PR #1, the security groundwork. It isn't merged.
  - `feat/secret-requests` holds this feature and is stacked on PR #1.
- **Earlier Claude Code session**, with the research behind this design and PR #1: `cd ~ && claude --resume 80339ffd-6b83-4091-90b2-5008cf1d7147`. It was started from `~`, so it doesn't appear in `claude -r` from the repo.
- **Machine-specific notes** (test-server hostnames, backups, DNS) stay out of this public repo. They're in Claude's private project memory.

## Done

1. **Security groundwork: PR #1.** It had to land before PocketDev carries secrets.
   - The phone's Ed25519 device key moved from MMKV to the iOS Keychain.
   - Sign-in uses a one-time challenge from the agent, replacing a signature over the time that was valid for 30 seconds.
   - Once Tailscale Serve fronts the agent, it stops accepting plain HTTP.
2. **The test Mac mini runs this branch's agent** behind Tailscale Serve, updated Dec 19 2026. It has the crash fix and the secrets relay, and it restarted cleanly twice.
3. **The fastlane `certs` lane** renews App Store signing with `match`, signed in with the App Store Connect API key.
4. **Fixed an agent crash in PR #1.** After upgrading, the agent crashed on its second boot, because migration 0011 was missing from `migrationChecks` (commit 8f9f2ef).
5. **The secret-request feature**, built and tested apart from a run on a real device (checklist below).

## Next

1. **Install the vault on the test mini.** It needs the mini's admin password, so run it in a terminal on the mini (steps below).
2. **Install TestFlight build 1.0.21 (22) on the iPhone** once its export compliance question is answered in App Store Connect. Then pair it with the test server (the phone needs Tailscale) and pair the vault.
3. **Try a request end to end**, then teach Hermes the skill.

### Renewing App Store signing (next due Dec 2027)

- Run `bundle exec fastlane certs` from `apps/mobile/ios`, then `pnpm deploy:ios:beta` from the repo root.
- `MATCH_GIT_URL` isn't needed, because the Matchfile defaults to the certs repo.
- `MATCH_PASSWORD` is the passphrase chosen when the certs repo was first encrypted. fastlane keeps it in the login keychain of a Mac where match ran before. Otherwise, put it in `apps/mobile/ios/fastlane/.env`, which git ignores.
- **match won't replace an expired certificate by itself.** It stops with "Your certificate '….cer' is not valid". When that happens:
  1. Delete the expired `.cer`, `.p12` and the App Store profile from the certs repo, then commit and push.
  2. Run `certs` again. It creates a new certificate and profile.
  3. If the new profile's name ends in a number, an expired profile with the plain name is still on the developer portal. Delete the expired one, run `MATCH_FORCE=true bundle exec fastlane certs`, then delete the numbered one. The build looks up the plain name.
- **fastlane may report a failed upload that worked.** fastlane 2.235 treats any `ERROR:` line from Apple's uploader as a failure, such as `Failed to create URL for 'CDUploaderStateInfoResumeFilePath'`. If the same output says `UPLOAD SUCCEEDED`, the build reached App Store Connect.
- **Each build needs an export compliance answer** before testers can install it. The Info.plist doesn't set `ITSAppUsesNonExemptEncryption`, so App Store Connect asks for every build.
- Don't use `fastlane match nuke`. It revokes every distribution certificate on the team, including the one other apps on the team use.

## Design

### Who is trusted

| Part | Runs as | Trusted with secrets? |
|---|---|---|
| Phone app | — | Yes. It holds the approval key behind Face ID. |
| Vault (new) | its own OS user (`_pocketdevvault`) | Yes. It holds the decryption key, in files the agent's user can't read. |
| PocketDev agent | the developer's user | **No.** It only relays sealed messages. |
| `secret` command (new) | whoever calls it | **No.** It only asks the vault and shows the output. |
| AI agents (Hermes etc.) | the developer's user | **No.** |

Agents run as the same user as PocketDev, so they could tamper with it. Two checks make that harmless:
- The phone signs exactly what it displayed.
- The phone encrypts the secret so only the vault can open it.

A tampered agent can delay or drop requests, but it can't approve one or read a secret.

### How a request flows

1. An agent runs `secret run namecheap-api --reason "update DNS" -- nc-dns set …`.
2. The `secret` command sends the request to the vault over a local socket.
3. The vault resolves the command to an absolute path and hashes the executable. It builds a request description: name, command, folder, reason, requester and expiry. It signs the description with its own key.
4. The PocketDev agent picks up pending requests from the vault socket. It stores them, sends a push, and emits a WebSocket event to connected phones.
5. The phone checks the vault's signature and shows the request. You approve with Face ID, then type or autofill the secret, or use one the phone remembered behind Face ID.
6. The phone seals the secret to the vault's X25519 key: an ephemeral X25519 key, HKDF-SHA256 and XChaCha20-Poly1305, with the request hash as associated data. It signs `{request hash, decision, sealed secret}` with its approval key and sends it to the agent.
7. The agent passes the response to the vault, which:
   1. checks the approval signature and the request hash
   2. decrypts the secret
   3. runs the approved executable as the developer's user, from a vault-owned copy, with a clean environment and the secret on **stdin**
8. The vault streams stdout, stderr and the exit code back to the `secret` command. The agent sees the command's output, never the secret.

The secret travels on stdin, not in an environment variable, because any process of the same user can read another's environment (`ps -E`).

### Pairing the phone with the vault

1. Run `sudo pocketdev-vault pair` on the server. It needs root, so an agent can't pair a key of its own.
2. The command prints a QR code holding the vault's public keys and a one-time 32-byte pairing secret.
3. The phone scans the code and creates an approval key in the Keychain, readable only after Face ID. It sends the approval public key through the agent with an HMAC over both keys, made with the pairing secret.
4. The vault checks the HMAC and stores the phone's key. Its reply carries an HMAC that the phone checks in turn.
5. The agent relays both messages but can't forge them.

### First version: what's in and what's later

| In the first version | Later |
|---|---|
| `secret run <name> -- <cmd>`, secret on stdin | `--env NAME` for tools that only read the environment (weaker) |
| `secret sudo -- <cmd>` (runs `sudo -S`) | Standing approvals: 15 minutes, or always for one script hash |
| `secret reveal <name>` for one-time codes, shown to the agent and labelled as such on the phone | Secrets stored in the vault, for approvals with no phone round trip |
| Secrets kept on the phone: type, autofill, or remember on this phone behind Face ID | Servers page in the console |
| Allow once / Deny | Hermes dashboard behind the console sign-in |
| macOS (launchd) and Linux (systemd) install | |
| Audit log in the vault | |

### What it doesn't protect against

An approved command runs as the developer's user, so a hostile process of that user can still subvert it. It could edit config files the command reads, or a script the command calls. The vault narrows this:
- It shows the absolute path and hash on the phone.
- It runs a copy the agents can't edit.
- It ignores the requester's environment apart from a small allowlist.

The approval screen remains the real protection. Deny any request you don't recognise. A command like `sh -c 'echo $SECRET'` would hand the secret straight back.

## Implementation checklist

- [x] Shared: request and response types, canonical request hash, sealed box, approval signatures, with tests (`packages/shared/src/{types,crypto}/secrets.ts`)
- [x] Vault: keys, socket server, pending requests, verification, running commands, audit log, pairing, with 32 tests (`apps/vault`)
- [x] `secret` command: `run`, `sudo`, `reveal`, `status`
- [x] Vault install and uninstall scripts for macOS and Linux, with `--dry-run` (`scripts/vault/`)
- [x] Agent: bridge to the vault socket, `secret_requests` table (migration 0012), push, WebSocket events, `/api/secrets/*` routes, with tests
- [x] Real agent and real vault tested end to end with a scripted phone: pairing, relay, approval, the command getting the secret, replay rejected
- [x] Mobile: vault pairing (QR), Secure Enclave approval key behind Face ID, request screen, push routing, remembered secrets. 29 tests pass and the Simulator build compiles. **Not yet run on a device:** pairing, Face ID signing and the Secure Enclave path are untested.
- [x] Agent skill for Hermes, Claude Code and Codex (`apps/vault/skill/SKILL.md`)
- [ ] Install on the test Mac mini and try it from the phone, first with a dev build, then TestFlight

## Deploy and test on the Mac mini

Each step here changes the mini or needs a password. Do them in order:

1. **Build.** Build the vault on an Apple Silicon Mac: `pnpm --filter @pocketdev/shared build && pnpm --filter @pocketdev/vault build`. That gives `apps/vault/dist/pocketdev-vault`, already re-signed.
2. **Install the vault.**
   - Preview the changes: `sudo scripts/vault/install.sh --run-as <you> --dry-run`.
   - Install: run the same command without `--dry-run`.
   - It needs the mini's admin password, once.
3. **Update the mini's agent to this branch.** Build the bundle and swap it in as before, which needs a restart. The fix for migration 0011 is on this branch, so restarts are safe now.
4. **Phone.**
   - Install a build that has the mobile changes (dev build or TestFlight).
   - Pair it with the agent if it isn't paired yet.
   - Run `sudo pocketdev-vault pair` on the mini, then in the app go to Settings → Secret vault → Pair vault.
5. **Try it:** `secret run demo --reason "first test" -- /bin/sh -c 'read s; echo "got ${#s} characters"'`
6. **Teach the agents.** Link the skill:
   - Hermes: `ln -s <repo>/apps/vault/skill ~/.hermes/skills/pocketdev-secrets`
   - Claude Code: `ln -s <repo>/apps/vault/skill ~/.claude/skills/pocketdev-secrets`

## Known follow-ups

- **Migration numbers clash.** The uncommitted automations work in the main checkout (`feat/automations-and-dx-upgrades`) also adds a migration 0011. One of them needs renumbering when the branches meet, and the new number must go into `migrationChecks`.
- **The agent installers don't install the vault yet.** It's a separate script, so it can be reviewed on its own first.
- **Exit codes don't reach the agent's records.** After an approval, the exit code ("exit 0") reaches the `secret` command and the vault's audit log, but the agent's record keeps `detail: null`.
- **Domain-matched Passwords autofill.** The secret field offers Passwords autofill, but suggestions only match a domain once the app has an Associated Domains `webcredentials` entitlement.
- **No pairing deep link, on purpose.** Pairing works only from an in-app QR scan, so a link on a web page can't make the phone pin a compromised agent's keys.
- **The mobile Jest suite has 10 failing suites that predate this work.** Among them are the keychain import chain through `device-key.ts`, a missing `BauhausBadge` and `getNewTaskDraft`. A clean checkout fails the same way.
- **Later work:** standing approvals (15 minutes, or always for one script hash), secrets stored in the vault, `--env NAME`, and a Servers page in the console.
