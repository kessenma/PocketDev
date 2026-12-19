/** An error with the HTTP status the socket server should answer with. */
export class VaultError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
