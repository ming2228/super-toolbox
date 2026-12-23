export class Result<T> {
  static MSG_SUCCESS: string = "success";
  static MSG_FAIN: string = "failed";

  private code: number;
  private success: boolean;
  private message: string;
  private result: T | null;
  private vaultLocked?: boolean;

  static ok<T>(result: T | null = null): Result<T> {
    return new Result<T>(200, "success", result);
  }

  static error<T>(code: number = 500, message?: string, result?: T): Result<T> {
    return new Result<T>(code, message || Result.MSG_FAIN, result);
  }

  static vaultLockedError<T>(message?: string): Result<T> {
    const result = new Result<T>(403, message || "请先解锁密钥");
    result.vaultLocked = true;
    return result;
  }

  static errorMsg<T>(message?: string, result?: T): Result<T> {
    return new Result<T>(500, message || Result.MSG_FAIN, result);
  }

  static build() {
    return new Result(0);
  }

  constructor(code: number, message?: string, result?: T | null) {
    this.code = code;
    this.success = code === 200;
    this.message = message || Result.MSG_SUCCESS;
    this.result = result || null;
  }

  setCode(code: number) {
    this.code = code;
    this.success = code === 200;
    return this;
  }

  setMessage(message: string) {
    this.message = message;
    return this;
  }

  setResult(result: T) {
    this.result = result;
    return this;
  }

  getCode() {
    return this.code;
  }

  getMessage() {
    return this.message;
  }

  getResult() {
    return this.result;
  }
}