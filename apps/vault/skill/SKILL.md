---
name: pocketdev-secrets
description: Use whenever a task needs a password, API key, token, sudo, or a one-time code (2FA). Ask for it with the `secret` command; the person approves on their phone and you never see the value. Never ask the person to paste a secret into chat, and never read secrets from files, the keychain or environment variables to work around this.
---

# Getting secrets with `secret`

This machine has a PocketDev vault. When you need a secret, ask for it with the `secret` command. The person gets a notification on their phone and sees:
- the exact command you want to run
- your working directory
- your reason

They approve with Face ID. The vault then runs your command with the secret on its **stdin**. You get the command's output and exit code, never the secret itself.

## Commands

```sh
# Run a command with a secret on its stdin
secret run <name> --reason "<why>" -- <command> [args...]

# Run a command as root; the login password goes to sudo, not to you
secret sudo --reason "<why>" -- <command> [args...]

# Get a one-time value, such as a 2FA code, printed to stdout
secret reveal <name> --reason "<why>"

# Check the vault is installed and a phone is paired
secret status
```

- `<name>` labels the secret, such as `namecheap-api`, `hetzner-token` or `apple-id-password`. Reuse the same name for the same secret, so the person's phone can fill in a value it remembered.
- Always give `--reason`. One short sentence that says what you're doing. Requests without a reason are more likely to be denied.
- Add `--label "<who you are>"` when several agents share the machine, for example `--label "hermes: dns agent"`.
- `--timeout <seconds>` sets how long to wait. The default is 300 and the maximum is 900.

## Passing the secret to tools

The secret arrives on stdin, followed by a newline. Use tools that read secrets from stdin:

```sh
secret run docker-hub --reason "push the release image" -- docker login -u myuser --password-stdin
secret run gh-token --reason "authenticate gh for the release" -- gh auth login --with-token
secret run hetzner-token --reason "list servers" -- sh -c 'read -r t; HCLOUD_TOKEN="$t" hcloud server list'
```

If a tool only takes the secret as an argument or an environment variable, wrap it in `sh -c 'read -r s; …'` as shown above. Keep the secret inside that one command:
- Don't echo it.
- Don't write it to a file.
- Don't pass it to anything that logs.

The person sees the whole command before approving. A command that prints the secret, such as `sh -c 'read s; echo $s'`, will be denied, and it also breaks their trust in you.

## Exit codes

| Code | Meaning |
|---|---|
| The command's own | It ran |
| 77 | Denied on the phone. Don't retry the same request. Ask the person what they want instead. |
| 78 | No answer before the request expired. The person may be away; tell them what you're waiting for. |
| 69 | The vault isn't installed or isn't running. Tell the person; don't look for the secret elsewhere. |
| 64 | Usage error |
| 127 | Command not found |

## Rules

- Never ask the person to paste a secret into the conversation.
- Never read secrets from `~/.hermes/.env`, the macOS keychain (`security find-generic-password`), shell history, or config files to avoid asking.
- Ask for one secret per request, for the specific command that needs it.
- `secret reveal` puts the value in front of you. Use it only for one-time codes that expire, never for passwords or API keys.
