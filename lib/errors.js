// @ts-check
// Error yang pesannya boleh langsung ditampilkan ke admin atau di log deploy (tanpa stack trace).

export class DeployError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "DeployError";
  }
}

export class RuntimeError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "RuntimeError";
  }
}
