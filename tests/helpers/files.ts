import fs from 'fs'
import { expect } from 'vitest'

/**
 * Removes a test's temp folder. Windows refuses (EPERM) while a process still
 * has it as its working directory, and one just killed takes about 100 ms to
 * go, so this retries for a few seconds.
 */
export function removeTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

/** Windows has no POSIX file modes: a chmod there only sets the read-only flag. */
export const hasFileModes = process.platform !== 'win32'

/** Asserts a file's permission bits, where the platform has them. */
export function expectMode(file: string, mode: number): void {
  if (!hasFileModes) return
  expect((fs.statSync(file).mode & 0o777).toString(8), file).toBe(mode.toString(8))
}
