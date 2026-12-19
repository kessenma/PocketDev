/**
 * Secret requests: a program on a paired server asks for a secret, the person
 * approves on their phone, and the vault (a separate OS user) runs the approved
 * command with the secret on stdin. See docs/secrets/STATUS.md.
 *
 * Trust: the phone and the vault trust each other. The PocketDev agent only
 * relays: everything it carries is signed by the vault or the phone, and the
 * secret itself is sealed to the vault's X25519 key.
 *
 * Encoding: keys, hashes, signatures and ciphertext are lowercase hex.
 */

/** What the secret is for. */
export type SecretRequestKind =
  /** `secret run <name> -- <cmd>`: the secret goes to the command on stdin. */
  | 'run'
  /** `secret sudo -- <cmd>`: the login password goes to `sudo -S`. */
  | 'sudo'
  /** `secret reveal <name>`: the value is shown to the requester (one-time codes). */
  | 'reveal'

export interface SecretRequester {
  /** OS user the request came from, as the `secret` command reported it. Not verified. */
  user: string
  /** Optional free-text label the requester gave (e.g. "hermes: dns agent"). Not verified. */
  label: string | null
}

/** What the vault signs and the phone displays. Every field is shown to the person. */
export interface SecretRequestDescriptor {
  v: 1
  /** `sr_` + 32 hex chars. */
  id: string
  kind: SecretRequestKind
  /** Label for the secret, e.g. `namecheap-api`. `sudo` for kind `sudo`. */
  name: string
  /** The command as requested. Empty for `reveal`. */
  argv: string[]
  /** Absolute path the vault resolved `argv[0]` to; null for `reveal`. */
  executable: string | null
  /** SHA-256 of that file when the request was made; null for `reveal`. */
  executableSha256: string | null
  /** Working directory the command runs in. */
  cwd: string
  /** Why the requester says it needs the secret. Not verified. */
  reason: string
  requester: SecretRequester
  /** Host name of the server. */
  host: string
  /** OS user the approved command runs as. */
  runAs: string
  /** Unix ms. */
  createdAt: number
  /** Unix ms. The vault refuses approvals after this. */
  expiresAt: number
  /** Fingerprint of the vault signing key (see vaultKeyId()). */
  vaultKeyId: string
}

export interface SignedSecretRequest {
  descriptor: SecretRequestDescriptor
  /** secretRequestHash(descriptor). */
  hash: string
  /** Ed25519 signature by the vault over vaultRequestSigningMessage(hash). */
  vaultSignature: string
}

export type SecretRequestStatus =
  | 'pending'
  /** Approved and accepted by the vault; the command ran or is running. */
  | 'approved'
  | 'denied'
  | 'expired'
  /** The requester went away (Ctrl-C, timeout) before an answer. */
  | 'cancelled'
  /** Approved, but the vault couldn't use it (bad signature, decrypt failure, spawn error). */
  | 'failed'

/** A request as the agent stores it and the phone lists it. */
export interface SecretRequestRecord extends SignedSecretRequest {
  status: SecretRequestStatus
  /** Unix ms, null while pending. */
  resolvedAt: number | null
  /** Short outcome text, e.g. "exit 0". Never contains the secret. */
  detail: string | null
}

/**
 * A secret sealed to the vault's X25519 key: X25519(ephemeral, vault) →
 * HKDF-SHA256 → XChaCha20-Poly1305, with the request hash as associated data.
 */
export interface SealedSecret {
  v: 1
  /** Ephemeral X25519 public key. */
  epk: string
  /** 24-byte nonce. */
  nonce: string
  /** Ciphertext + 16-byte tag. */
  ct: string
}

export type SecretDecision = 'approve' | 'deny'

/** The phone's answer. Signed with its approval key (P-256, Secure Enclave, needs Face ID). */
export interface SecretApproval {
  v: 1
  requestId: string
  /** Must equal the hash of the descriptor the vault issued. */
  requestHash: string
  decision: SecretDecision
  /** Required when approving `run`, `sudo` and `reveal`; null when denying. */
  sealed: SealedSecret | null
  /** Unix ms. */
  signedAt: number
  /** approvalKeyId() of the signing key. */
  approvalKeyId: string
  /** DER-encoded ECDSA P-256 / SHA-256 signature over secretApprovalMessage(). */
  signature: string
}

// ── Pairing the phone with the vault ──────────────────────────────────────────

/** Shown as a QR code by `sudo pocketdev-vault pair`. Never passes through the agent. */
export interface VaultPairingOffer {
  v: 1
  pairingId: string
  /** 32-byte one-time pairing secret. */
  secret: string
  /** Vault Ed25519 public key (signs requests). */
  vaultSignPub: string
  /** Vault X25519 public key (secrets are sealed to it). */
  vaultBoxPub: string
  host: string
  /** Unix ms. */
  expiresAt: number
}

/** Phone → agent → vault. */
export interface VaultPairRequest {
  v: 1
  pairingId: string
  /** Uncompressed P-256 public key (65 bytes) of the phone's approval key. */
  approvalPub: string
  deviceName: string
  /** vaultPairingMac(secret, 'phone', …). */
  mac: string
}

/** Vault → agent → phone. */
export interface VaultPairResult {
  approvalKeyId: string
  /** vaultPairingMac(secret, 'vault', …). The phone checks it before trusting the pairing. */
  mac: string
}

export interface VaultPairedKey {
  id: string
  deviceName: string
  pairedAt: number
}

export interface VaultInfo {
  version: string
  vaultSignPub: string
  vaultBoxPub: string
  vaultKeyId: string
  host: string
  runAs: string
  pairedKeys: VaultPairedKey[]
}

/** GET /api/secrets/vault. */
export interface VaultStatus {
  /** True when the agent can reach the vault socket. */
  reachable: boolean
  socketPath: string
  info: VaultInfo | null
  error: string | null
}

// ── WebSocket events (agent → phone) ──────────────────────────────────────────

export interface SecretRequestedEvent {
  request: SecretRequestRecord
}

export interface SecretResolvedEvent {
  id: string
  status: SecretRequestStatus
  detail: string | null
}

// ── Vault socket protocol (`secret` CLI ↔ vault) ──────────────────────────────

export interface VaultRunRequest {
  kind: SecretRequestKind
  name: string
  argv: string[]
  cwd: string
  reason: string
  label?: string | null
  /** The caller's OS user name, as the CLI reports it. Not verified. */
  user?: string
  /** How long to wait for an answer. The vault caps it. */
  timeoutMs?: number
}

/** Streamed back to the CLI as newline-delimited JSON. */
export type VaultRunEvent =
  | { type: 'pending'; request: SignedSecretRequest }
  | { type: 'approved' }
  | { type: 'denied' }
  | { type: 'expired' }
  /** base64 chunk of the command's stdout. */
  | { type: 'stdout'; data: string }
  /** base64 chunk of the command's stderr. */
  | { type: 'stderr'; data: string }
  /** Only for `reveal`. */
  | { type: 'secret'; value: string }
  | { type: 'exit'; code: number | null; signal: string | null }
  | { type: 'error'; message: string }

/** Vault socket response to the agent's long poll. */
export interface VaultPendingResponse {
  /** Increments on every change; pass it back as `since`. */
  version: number
  pending: SignedSecretRequest[]
  /** Requests resolved recently (last few minutes), so the agent can mark them. */
  resolved: SecretResolvedEvent[]
}
