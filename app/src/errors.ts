export type ErrorCode = "invalid" | "not_found" | "conflict" | "forbidden";

export class SwitchboardError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SwitchboardError";
  }
}
