// Orca runs a trusted-worker plugin in Node, but .orca/types ships only the Orca typings,
// not @types/node. These minimal declarations cover the Node APIs the worker and its tests use.

declare const process: {
  env: Record<string, string | undefined>
  platform: string
  execPath: string
}

declare module 'node:child_process' {
  export type DataStream = {
    on(event: 'data', listener: (chunk: Uint8Array) => void): unknown
    on(event: 'error', listener: (error: Error) => void): unknown
  }
  export type ChildProcess = {
    stdout: DataStream | null
    stderr: DataStream | null
    on(event: 'error', listener: (error: Error) => void): unknown
    on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown
    kill(signal?: string): boolean
    unref(): void
  }
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: { env?: Record<string, string | undefined>; cwd?: string }
  ): ChildProcess
}

declare module 'node:http' {
  export type IncomingMessage = {
    method?: string
    url?: string
    headers: Record<string, string | string[] | undefined>
    on(event: 'data', listener: (chunk: Uint8Array) => void): unknown
    on(event: 'end', listener: () => void): unknown
  }
  export type ServerResponse = {
    statusCode: number
    setHeader(name: string, value: string): void
    end(body?: string): void
  }
  export type Server = {
    listen(port: number, host: string, callback?: () => void): Server
    address(): { port?: number } | string | null
    close(callback?: () => void): unknown
  }
  export function createServer(
    handler: (request: IncomingMessage, response: ServerResponse) => void
  ): Server
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function writeFileSync(path: string, data: string, options?: { mode?: number }): void
  export function chmodSync(path: string, mode: number): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...parts: string[]): string
  export function basename(path: string, suffix?: string): string
}
