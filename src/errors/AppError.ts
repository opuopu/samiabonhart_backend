class AppError extends Error {
  public statusCode: number;
  /** Optional machine-readable code the apps can switch on (e.g. OPEN_BOOKING). */
  public code?: string;
  /** Optional extra details sent back with the error (e.g. which setup items are missing). */
  public data?: unknown;

  constructor(statusCode: number, message: string, stack = '') {
    super(message);
    this.statusCode = statusCode;

    
    if (stack) {
      this.stack = stack;
    } else {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

export default AppError;

/** AppError with a machine-readable code in the response body. */
export const codedError = (statusCode: number, message: string, code: string, data?: unknown): AppError => {
  const err = new AppError(statusCode, message);
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
};
