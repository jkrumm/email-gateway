/** The outside world the CLI touches, injected so tests run without a network, secrets-run or a disk. */
export type HttpFetch = (
  url: string,
  headers: Readonly<Record<string, string>>,
  init?: { readonly method: 'POST'; readonly body?: string },
) => Promise<Response>

export type RunResult = { readonly exitCode: number; readonly stdout: string }

export type CliPorts = {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  readonly fetch: HttpFetch
  readonly run: (argv: readonly string[]) => Promise<RunResult>
  readonly exists: (path: string) => Promise<boolean>
  readonly isDirectory: (path: string) => Promise<boolean>
  /** Resolves false, and writes nothing, when the file exists and overwrite is off. */
  readonly writeFile: (path: string, bytes: Uint8Array, overwrite: boolean) => Promise<boolean>
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
}

/** A failure the user reads as one error line. Exit codes: 2 usage, 3 not found, 1 anything else. */
export class CliError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode: number) {
    super(message)
    this.exitCode = exitCode
  }
}
