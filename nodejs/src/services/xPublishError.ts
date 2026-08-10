export class XPublishError extends Error {
  constructor(message: string, public readonly outcome: "failed" | "uncertain" = "failed") {
    super(message);
  }
}
