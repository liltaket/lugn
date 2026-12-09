/** A refusal a request handler answers with an HTTP `status` and a stable `code`. */
export class StatusError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
