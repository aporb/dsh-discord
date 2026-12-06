/**
 * Voice decode port (ISSUE-6 / #10): user audio → canonical 16 kHz mono PCM16
 * WAV, memory only.
 *
 * ffmpeg's WAV muxer is unusable for the host: to a pipe it writes RIFF/data
 * sizes of 0xFFFFFFFF and a LIST chunk (data at offset 70), while the host
 * `validateWave` requires data at offset 36 with exact RIFF/data sizes. The
 * red-team STT-1 blocker. So this port decodes to raw `s16le` PCM, caps the
 * stream at `-t 121`, assembles the 44-byte canonical WAV in code, and
 * refuses anything strictly >120 s — never silently truncating.
 *
 * Containment: absolute binary path only (no PATH lookup), fixed argv array
 * (no shell), stdin-only input (no URLs/paths inside untrusted containers),
 * `-protocol_whitelist pipe`, minimal env, bounded stdout, SIGKILL of the
 * child process group on timeout/abort, and error mapping to values.
 */

import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'

/** Absolute candidates only; the first executable wins (no PATH trust). */
export const FFMPEG_CANDIDATES: readonly string[] = [
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
]

/** Fixed argv: raw s16le PCM on stdout, one audio stream, at most 121 s. */
export const FFMPEG_ARGS: readonly string[] = [
  '-nostdin',
  '-hide_banner',
  '-loglevel',
  'error',
  '-protocol_whitelist',
  'pipe',
  '-i',
  'pipe:0',
  '-map',
  '0:a:0',
  '-vn',
  '-sn',
  '-dn',
  '-ac',
  '1',
  '-ar',
  '16000',
  '-acodec',
  'pcm_s16le',
  '-f',
  's16le',
  '-t',
  '121',
  'pipe:1',
]

/** One second of canonical PCM16 mono 16 kHz audio. */
export const PCM_BYTES_PER_SECOND = 32_000
/** Hard host limit: decoded canonical WAV bytes per request. */
export const MAX_WAV_BYTES = 4 * 1024 * 1024
/** Hard host limit: admitted recording duration. The host rejects only `>`. */
export const MAX_AUDIO_SECONDS = 120
/** Decode wall-clock bound for one note. */
export const DECODE_TIMEOUT_MS = 10_000
/** `-t 121` can emit at most 121 s of PCM; +4 KiB covers stream padding. */
const MAX_STDOUT_BYTES = 121 * PCM_BYTES_PER_SECOND + 4_096
const MAX_STDERR_BYTES = 4_096

/** One spawn request; the port owns timeout/abort/kill semantics. */
export interface ExecFileRequest {
  file: string
  args: readonly string[]
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
  env: Readonly<Record<string, string>>
  input: Uint8Array
  signal?: AbortSignal
  /** Test/observability hook: the spawned child's pid (process-group leader). */
  onSpawn?: (pid: number) => void
}

export interface ExecFileResult {
  code: number | null
  stdout: Uint8Array
  stderr: string
  timedOut: boolean
  overflow: boolean
  aborted: boolean
}

/** Injectable process port (production: `createNodeExecFilePort`). */
export type ExecFilePort = (request: ExecFileRequest) => Promise<ExecFileResult>

export type DecodeAudioResult =
  | { outcome: 'decoded'; wav: Uint8Array }
  | { outcome: 'too-long' }
  | { outcome: 'unsupported-codec' }
  | { outcome: 'timeout' }
  | { outcome: 'aborted' }
  | { outcome: 'unavailable' }
  | { outcome: 'failed' }

export interface DecodeAudioPort {
  decode(input: Uint8Array, options?: { signal?: AbortSignal }): Promise<DecodeAudioResult>
}

export type CanonicalWavValidation =
  | { ok: true; seconds: number }
  | { ok: false; reason: 'invalid-wav' | 'too-long' | 'too-large' }

/** Assemble the host's exact 44-byte canonical WAV header around PCM bytes. */
export function buildCanonicalWav(pcm: Uint8Array): Uint8Array {
  const wav = new Uint8Array(44 + pcm.byteLength)
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  const ascii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      wav[offset + index] = text.charCodeAt(index)
    }
  }
  ascii(0, 'RIFF')
  view.setUint32(4, wav.byteLength - 8, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, 16_000, true)
  view.setUint32(28, PCM_BYTES_PER_SECOND, true)
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  view.setUint32(40, pcm.byteLength, true)
  wav.set(pcm, 44)
  return wav
}

/**
 * Mirror of the host `validateWave` (dsh-experimental-speech-to-text/wave.ts):
 * RIFF/WAVE/fmt consistency, PCM/mono/16 kHz/16-bit, even data, exact sizes,
 * ≤4 MiB and duration strictly `> 120 s` refused (exactly 120.0 s is valid).
 */
export function validateCanonicalWav(wav: Uint8Array): CanonicalWavValidation {
  if (wav.byteLength < 46 || wav.byteLength > MAX_WAV_BYTES) {
    return { ok: false, reason: wav.byteLength > MAX_WAV_BYTES ? 'too-large' : 'invalid-wav' }
  }
  const data = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength)
  if (data.toString('ascii', 0, 4) !== 'RIFF'
    || data.toString('ascii', 8, 12) !== 'WAVE'
    || data.toString('ascii', 12, 16) !== 'fmt '
    || data.readUInt32LE(16) !== 16
    || data.readUInt16LE(20) !== 1
    || data.readUInt16LE(22) !== 1
    || data.readUInt32LE(24) !== 16_000
    || data.readUInt32LE(28) !== PCM_BYTES_PER_SECOND
    || data.readUInt16LE(32) !== 2
    || data.readUInt16LE(34) !== 16
    || data.toString('ascii', 36, 40) !== 'data'
    || data.readUInt32LE(4) !== data.length - 8
    || data.readUInt32LE(40) !== data.length - 44
    || (data.length - 44) % 2 !== 0) {
    return { ok: false, reason: 'invalid-wav' }
  }
  const seconds = (data.length - 44) / PCM_BYTES_PER_SECOND
  if (seconds > MAX_AUDIO_SECONDS) return { ok: false, reason: 'too-long' }
  return { ok: true, seconds }
}

/** ffmpeg stderr shapes that mean "this container/codec is not decodable". */
const UNSUPPORTED_STDERR = /invalid data|could not find codec|unknown input format|moov atom not found|decoder.*not found|unsupported|error while decoding/iu

/** Classify a non-zero ffmpeg exit from its bounded stderr. */
function classifyFailure(stderr: string): DecodeAudioResult {
  return UNSUPPORTED_STDERR.test(stderr) ? { outcome: 'unsupported-codec' } : { outcome: 'failed' }
}

/** Production process port: spawn, bounded pipes, process-group SIGKILL. */
export function createNodeExecFilePort(): ExecFilePort {
  return request => new Promise<ExecFileResult>((resolve) => {
    let stdout = Buffer.alloc(0)
    let stderr = ''
    let overflow = false
    let timedOut = false
    let aborted = false
    let settled = false
    const child = spawn(request.file, [...request.args], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...request.env },
    })
    const pid = child.pid
    if (pid !== undefined) request.onSpawn?.(pid)
    const kill = (): void => {
      if (pid !== undefined) {
        try {
          process.kill(-pid, 'SIGKILL')
          return
        } catch { /* fall through to the direct kill */ }
      }
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout: new Uint8Array(stdout), stderr, timedOut, overflow, aborted })
    }
    const onAbort = (): void => {
      aborted = true
      kill()
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, request.timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      if (overflow) return
      const next = Buffer.concat([stdout, chunk])
      if (next.byteLength > request.maxStdoutBytes) {
        overflow = true
        kill()
        return
      }
      stdout = next
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length >= request.maxStderrBytes) return
      stderr += chunk.toString('utf8').slice(0, request.maxStderrBytes - stderr.length)
    })
    child.on('error', () => { finish(null) })
    child.on('close', (code) => { finish(code) })
    if (request.signal?.aborted === true) onAbort()
    else request.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      child.stdin.write(new Uint8Array(request.input))
      child.stdin.end()
    } catch { /* the close/error handler settles the promise */ }
  })
}

/** Find the first executable absolute ffmpeg candidate. */
async function findFfmpeg(
  candidates: readonly string[],
  isExecutable: (candidate: string) => boolean | Promise<boolean>,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      if (await isExecutable(candidate)) return candidate
    } catch { /* try the next absolute candidate */ }
  }
  return undefined
}

function defaultIsExecutable(candidate: string): Promise<boolean> {
  // X_OK: the candidate must be executable, not merely present.
  return access(candidate, 1).then(() => true, () => false)
}

export function createFfmpegDecodePort(options: {
  exec?: ExecFilePort
  candidates?: readonly string[]
  isExecutable?: (candidate: string) => boolean | Promise<boolean>
  timeoutMs?: number
} = {}): DecodeAudioPort {
  const exec = options.exec ?? createNodeExecFilePort()
  const candidates = options.candidates ?? FFMPEG_CANDIDATES
  const isExecutable = options.isExecutable ?? defaultIsExecutable
  const timeoutMs = options.timeoutMs ?? DECODE_TIMEOUT_MS
  let binary: string | undefined
  let discovered = false

  return {
    async decode(input, decodeOptions) {
      if (decodeOptions?.signal?.aborted === true) return { outcome: 'aborted' }
      if (!discovered) {
        binary = await findFfmpeg(candidates, isExecutable)
        discovered = true
      }
      if (binary === undefined) return { outcome: 'unavailable' }

      let result: ExecFileResult
      try {
        result = await exec({
          file: binary,
          args: FFMPEG_ARGS,
          timeoutMs,
          maxStdoutBytes: MAX_STDOUT_BYTES,
          maxStderrBytes: MAX_STDERR_BYTES,
          env: { PATH: '/usr/bin:/bin' },
          input,
          ...(decodeOptions?.signal === undefined ? {} : { signal: decodeOptions.signal }),
        })
      } catch {
        return { outcome: 'failed' }
      }
      if (result.aborted) return { outcome: 'aborted' }
      if (result.timedOut) return { outcome: 'timeout' }
      if (result.overflow) return { outcome: 'failed' }
      if (result.code !== 0) return classifyFailure(result.stderr)
      if (result.stdout.byteLength === 0 || result.stdout.byteLength % 2 !== 0) return { outcome: 'failed' }

      const wav = buildCanonicalWav(result.stdout)
      const validation = validateCanonicalWav(wav)
      if (!validation.ok) return validation.reason === 'too-long' ? { outcome: 'too-long' } : { outcome: 'failed' }
      return { outcome: 'decoded', wav }
    },
  }
}
