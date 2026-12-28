/** F-027: looks at an uploaded file before it is kept. */
export const FILE_SCAN_PORT = Symbol('FileScanPort');

export interface FileScanPort {
  /**
   * Returns when the file holds nothing known to be harmful. Throws 400 when it does, and 503 when
   * nobody could look at it: a file nobody looked at is not stored. `uploadedBy` is the account id, for
   * the log: a refused file leaves no other trace of who brought it.
   */
  assertClean(body: Buffer, uploadedBy: string): Promise<void>;
}
