/**
 * The default `say` engine (ISSUE-7 / #11, PR 11a): zero new dependencies —
 * `/usr/bin/say` renders a private WAV, ffmpeg encodes OGG/Opus 48 kHz mono,
 * and both run through argv arrays (never a shell) with bounded output and
 * SIGKILL timeouts.
 *
 * The integration hazard this module exists for: `say` exits 0 and renders
 * the DEFAULT voice for a name it cannot use (`Nope Voice`, an uninstalled
 * premium voice) — and some listed voices are silently substituted for their
 * compact base (`Samantha (Enhanced)` is listed but renders as compact
 * Samantha). A quality tier in the catalog is therefore never evidence that
 * a voice will render; only a render probe is. Validation never compares a
 * voice to itself: a quality-tier name is compared against its base voice,
 * and every other name against the OS default render.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { errorCode } from '../dsh/error-code.js'
import type { TtsEngine, TtsEngineNotice, TtsSynthesisOutcome } from '../features/tts.js'
import {
  TTS_FFMPEG_TIMEOUT_MS,
  TTS_MAX_OGG_BYTES,
  TTS_SAY_TIMEOUT_MS,
} from '../features/tts.js'

/** `say` is fixed on macOS; never resolved through PATH. */
export const SAY_PATH = '/usr/bin/say'
/** ffmpeg candidates in resolution order; the first executable wins. */
export const FFMPEG_CANDIDATES: readonly string[] = [
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
]
/** `say -v '?'` is a small, fast process; bounded like every child here. */
export const SAY_CATALOG_TIMEOUT_MS = 5_000
export const SAY_CATALOG_MAX_BYTES = 256 * 1024
/** The fixed, non-private text spoken by a render probe. */
export const SAY_PROBE_TEXT = 'Voice check.'
/** stderr is diagnostics only; keep it tiny. */
const STDERR_MAX_BYTES = 8 * 1024

/** One child-process outcome (never throws; every failure is a value). */
export interface ExecFileOutcome {
  code: number | null
  stdout: Uint8Array
  stderr: string
  timedOut: boolean
  aborted: boolean
  spawnFailed: boolean
  /** stdout exceeded the caller's bound (the child was killed). */
  stdoutOverflowed: boolean
}

export interface ExecFileOptions {
  timeoutMs: number
  maxStdoutBytes: number
  signal?: AbortSignal
}

/** The injected process face: tests never spawn a real binary. */
export interface ExecFilePort {
  run(file: string, args: readonly string[], options: ExecFileOptions): Promise<ExecFileOutcome>
}

function killProcessGroup(child: {
  pid?: number | undefined
  kill: (signal?: NodeJS.Signals) => boolean
}): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {
      // Not a group leader (or already gone): fall through to the child.
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // Already dead.
  }
}

/**
 * The production exec port: argv arrays, no shell, hard SIGKILL on timeout,
 * abort or bounded-output overflow (the whole process group, so an ffmpeg
 * child cannot outlive its parent).
 */
export function createNodeExecFilePort(): ExecFilePort {
  return {
    run(file, args, options) {
      return new Promise<ExecFileOutcome>((resolve) => {
        let settled = false
        let timedOut = false
        let aborted = false
        let overflowed = false
        const stdout: Uint8Array[] = []
        let stdoutBytes = 0
        let stderr = ''
        const timerRef: { current: NodeJS.Timeout | undefined } = { current: undefined }
        const onAbort = (): void => {
          aborted = true
          if (child !== undefined) killProcessGroup(child)
        }
        const child = (() => {
          try {
            return spawn(file, [...args], {
              // A distinct process group lets one SIGKILL reach ffmpeg's
              // children; stdin is unused and closed.
              detached: process.platform !== 'win32',
              stdio: ['ignore', 'pipe', 'pipe'],
            })
          } catch {
            return undefined
          }
        })()
        const finish = (outcome: Omit<ExecFileOutcome, 'stdout' | 'stderr' | 'timedOut' | 'aborted' | 'stdoutOverflowed'>): void => {
          if (settled) return
          settled = true
          if (timerRef.current !== undefined) clearTimeout(timerRef.current)
          options.signal?.removeEventListener('abort', onAbort)
          resolve({
            ...outcome,
            stdout: Buffer.concat(stdout.map(chunk => Buffer.from(chunk))),
            stderr: stderr.slice(0, STDERR_MAX_BYTES),
            timedOut,
            aborted,
            stdoutOverflowed: overflowed,
          })
        }
        if (child === undefined) {
          finish({ code: null, spawnFailed: true })
          return
        }
        const timer = setTimeout(() => {
          timedOut = true
          killProcessGroup(child)
        }, options.timeoutMs)
        timerRef.current = timer
        timer.unref()
        if (options.signal?.aborted === true) {
          onAbort()
        } else {
          options.signal?.addEventListener('abort', onAbort, { once: true })
        }
        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.byteLength
          if (stdoutBytes > options.maxStdoutBytes) {
            overflowed = true
            killProcessGroup(child)
            return
          }
          stdout.push(new Uint8Array(chunk))
        })
        child.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length >= STDERR_MAX_BYTES) return
          stderr += chunk.toString('utf8')
        })
        child.on('error', () => { finish({ code: null, spawnFailed: true }) })
        child.on('close', (code: number | null) => {
          finish({ code, spawnFailed: false })
        })
      })
    },
  }
}

/**
 * Parse `say -v '?'` output. Format (measured on macOS 27.2.1): the voice
 * name column may contain single spaces and parentheses, then at least one
 * space, the locale (`en_US`), whitespace and a `#` comment. Duplicate lines
 * occur (the same voice enumerated twice) and are deduped; malformed lines
 * are ignored rather than failing the catalog. Never throws.
 */
export function parseSayVoiceCatalog(output: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^(.+?)\s+[a-z]{2,4}_[A-Za-z]{2,4}\s*#/u.exec(line)
    const name = match?.[1]?.trim()
    if (name === undefined || name === '') continue
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

export interface SayCatalogDeps {
  exec?: ExecFilePort
  exists?: (path: string) => boolean
  log?: (event: string, detail?: unknown) => void
}

/**
 * Lazy, cached voice catalog: spawned at most once per process, bounded, and
 * never throwing — an unavailable catalog degrades to "no `-v`" (the OS
 * default voice) instead of failing the feature.
 */
export function createSayVoiceCatalog(deps: SayCatalogDeps = {}): () => Promise<string[] | undefined> {
  const exec = deps.exec ?? createNodeExecFilePort()
  const exists = deps.exists ?? existsSync
  let pending: Promise<string[] | undefined> | undefined
  return () => {
    if (pending !== undefined) return pending
    pending = (async (): Promise<string[] | undefined> => {
      if (!exists(SAY_PATH)) return undefined
      const outcome = await exec.run(SAY_PATH, ['-v', '?'], {
        timeoutMs: SAY_CATALOG_TIMEOUT_MS,
        maxStdoutBytes: SAY_CATALOG_MAX_BYTES,
      })
      if (outcome.spawnFailed || outcome.timedOut || outcome.aborted || outcome.code !== 0) {
        deps.log?.('discord_tts_catalog_failed', {
          reason: outcome.spawnFailed ? 'spawn-failed' : outcome.timedOut ? 'timeout' : outcome.code !== 0 ? 'exit' : 'aborted',
        })
        return undefined
      }
      const names = parseSayVoiceCatalog(Buffer.from(outcome.stdout).toString('utf8'))
      return names.length === 0 ? undefined : names
    })().catch(() => undefined)
    return pending
  }
}

/** The voice name without its ` (…)` qualifier (`Samantha` from `Samantha (English (US))`). */
export function sayVoiceBaseName(name: string): string {
  const index = name.indexOf(' (')
  return index === -1 ? name : name.slice(0, index)
}

/** ` (Enhanced)` / ` (Premium)` are the only quality tiers macOS lists. */
const VOICE_TIERS = ['Enhanced', 'Premium'] as const

function isTierVariant(name: string): { base: string; tier: string } | undefined {
  for (const tier of VOICE_TIERS) {
    const suffix = ` (${tier})`
    if (name.endsWith(suffix)) {
      const base = name.slice(0, -suffix.length)
      if (base !== '') return { base, tier }
    }
  }
  return undefined
}

export type SayVoiceStatus = 'validated' | 'missing' | 'silently-substituted' | 'unverified'

/** The validated choice: `effectiveVoice === undefined` means "use the OS default". */
export interface SayVoiceValidation {
  status: SayVoiceStatus
  requested: string
  /** The voice to pass with `-v`; undefined omits `-v` (OS default). */
  effectiveVoice: string | undefined
}

export interface SayVoiceValidationDeps {
  exec: ExecFilePort
  exists?: (path: string) => boolean
  signal?: AbortSignal
  /** Private 0700 directory factory (tests inject a spy). */
  makeTempDir?: () => Promise<string>
  probeText?: string
  log?: (event: string, detail?: unknown) => void
}

async function renderVoice(
  deps: SayVoiceValidationDeps,
  dir: string,
  label: string,
  voice: string | undefined,
  probeText: string,
): Promise<Uint8Array | undefined> {
  const outputPath = join(dir, `${label}.wav`)
  const args = [
    ...(voice === undefined ? [] : ['-v', voice]),
    '-o',
    outputPath,
    '--data-format=LEI16@22050',
    probeText,
  ]
  const outcome = await deps.exec.run(SAY_PATH, args, {
    timeoutMs: TTS_SAY_TIMEOUT_MS,
    maxStdoutBytes: 64 * 1024,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  })
  if (outcome.spawnFailed || outcome.timedOut || outcome.aborted || outcome.code !== 0) return undefined
  try {
    const bytes = new Uint8Array(await readFile(outputPath))
    return bytes.byteLength === 0 ? undefined : bytes
  } catch {
    return undefined
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let index = 0; index < a.byteLength; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

/**
 * Validate one configured voice against the catalog and — mandatorily — a
 * render probe (TTS-1). Rules (never compare a voice to itself):
 * - absent from the catalog -> `missing` (OS default + actionable line);
 * - quality tier (`X (Enhanced)`/`X (Premium)`) whose render equals the BASE
 *   voice's render -> `silently-substituted` (the listed-but-dead trap);
 * - render equals the OS default's render -> `validated` (the user gets the
 *   default behaviour anyway; `Ava (Premium)` on this Mac);
 * - otherwise, renders distinctly -> `validated`;
 * - anchor unavailable -> `unverified` (speak the requested voice, log once;
 *   never claim substitution without byte evidence).
 */
export async function validateSayVoice(
  requested: string,
  catalog: readonly string[] | undefined,
  deps: SayVoiceValidationDeps,
): Promise<SayVoiceValidation> {
  if (catalog === undefined) {
    // Catalog failure: fall back to the OS default without claiming the
    // configured voice is missing (it may be perfectly installed).
    return { status: 'unverified', requested, effectiveVoice: undefined }
  }
  const listed = new Set(catalog)
  const listedBases = new Set(catalog.map(sayVoiceBaseName))
  const present = listed.has(requested)
    || listedBases.has(requested)
    || listedBases.has(sayVoiceBaseName(requested))
  if (!present) return { status: 'missing', requested, effectiveVoice: undefined }
  if (!(deps.exists ?? existsSync)(SAY_PATH)) {
    return { status: 'unverified', requested, effectiveVoice: undefined }
  }

  const makeTempDir = deps.makeTempDir ?? (async () => mkdtemp(join(tmpdir(), 'dsh-tts-voice-')))
  const probeText = deps.probeText ?? SAY_PROBE_TEXT
  let dir: string | undefined
  try {
    dir = await makeTempDir()
    const tier = isTierVariant(requested)
    const requestedRender = await renderVoice(deps, dir, 'requested', requested, probeText)
    if (requestedRender === undefined) {
      // Listed but cannot render at all: not usable.
      return { status: 'missing', requested, effectiveVoice: undefined }
    }
    const defaultRender = await renderVoice(deps, dir, 'default', undefined, probeText)
    if (defaultRender !== undefined) {
      if (sameBytes(requestedRender, defaultRender)) {
        // Same render as the OS default: validated, effective voice stays.
        return { status: 'validated', requested, effectiveVoice: requested }
      }
      if (tier !== undefined) {
        const baseRender = await renderVoice(deps, dir, 'base', tier.base, probeText)
        if (baseRender !== undefined && sameBytes(requestedRender, baseRender)) {
          return { status: 'silently-substituted', requested, effectiveVoice: undefined }
        }
      }
      return { status: 'validated', requested, effectiveVoice: requested }
    }
    // No anchor render to compare against: do not invent a substitution.
    return { status: 'unverified', requested, effectiveVoice: requested }
  } catch {
    return { status: 'unverified', requested, effectiveVoice: undefined }
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export interface SayEngineDeps {
  /** The live configured voice (settings can change without a rebuild). */
  voice: () => string
  exec?: ExecFilePort
  exists?: (path: string) => boolean
  catalog?: () => Promise<string[] | undefined>
  signal?: AbortSignal
  log?: (event: string, detail?: unknown) => void
  makeTempDir?: () => Promise<string>
}

/** The `say` engine face: the generic TTS engine plus its validation view. */
export interface SayEngine extends TtsEngine {
  readonly id: 'say'
  validation(): Promise<SayVoiceValidation>
  /** Present on this engine: the one-shot voice-unavailable notice. */
  takeNotice(): TtsEngineNotice | undefined
}

/**
 * The `say` engine: async startup voice validation (cached per voice, never
 * blocking boot), private temp dir per synthesis (0700, text file 0600, `say
 * -f` so the answer never rides argv), ffmpeg OGG/Opus 48 kHz mono 32k voip,
 * SIGKILL timeouts and bounded stdout. Every failure is a value.
 */
export function createSayEngine(deps: SayEngineDeps): SayEngine {
  const exec = deps.exec ?? createNodeExecFilePort()
  const exists = deps.exists ?? existsSync
  const catalog = deps.catalog ?? createSayVoiceCatalog({ exec, exists, ...(deps.log === undefined ? {} : { log: deps.log }) })
  const makeTempDir = deps.makeTempDir ?? (async () => mkdtemp(join(tmpdir(), 'dsh-tts-say-')))
  const log = deps.log ?? ((): void => {})
  let cachedFor: string | undefined
  let cached: Promise<SayVoiceValidation> | undefined
  let notice: TtsEngineNotice | undefined
  let noticeConsumed = false

  function validationFor(requested: string): Promise<SayVoiceValidation> {
    if (cachedFor === requested && cached !== undefined) return cached
    cachedFor = requested
    cached = (async (): Promise<SayVoiceValidation> => {
      const names = await catalog()
      const result = await validateSayVoice(requested, names, {
        exec,
        exists,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(deps.makeTempDir === undefined ? {} : { makeTempDir: deps.makeTempDir }),
        log,
      })
      if (result.status === 'missing' || result.status === 'silently-substituted') {
        log('discord_tts_voice_invalid', { voice: requested, status: result.status })
        if (!noticeConsumed) notice = { kind: 'voice-unavailable', voice: requested }
      } else {
        log('discord_tts_voice_validated', { voice: requested, status: result.status })
      }
      return result
    })().catch((): SayVoiceValidation => ({ status: 'unverified', requested, effectiveVoice: undefined }))
    return cached
  }

  // Fire-and-forget at composition: validation never delays boot or throws.
  void validationFor(deps.voice())

  async function synthesize(text: string, signal?: AbortSignal): Promise<TtsSynthesisOutcome> {
    if (text.trim() === '') return { outcome: 'failed' }
    if (!exists(SAY_PATH)) return { outcome: 'unavailable' }
    const ffmpeg = FFMPEG_CANDIDATES.find(candidate => exists(candidate))
    if (ffmpeg === undefined) return { outcome: 'unavailable' }
    const effectiveSignal = signal ?? deps.signal
    const validation = await validationFor(deps.voice())
    const effectiveVoice = validation.effectiveVoice
    let dir: string | undefined
    try {
      dir = await makeTempDir()
      const textPath = join(dir, 'speech.txt')
      const wavPath = join(dir, 'speech.wav')
      // The answer text NEVER rides argv (it would be world-readable in the
      // process list): a 0600 file inside the private directory carries it.
      await writeFile(textPath, text, { mode: 0o600 })
      const sayRun = await exec.run(SAY_PATH, [
        ...(effectiveVoice === undefined ? [] : ['-v', effectiveVoice]),
        '-f',
        textPath,
        '-o',
        wavPath,
        '--data-format=LEI16@22050',
      ], {
        timeoutMs: TTS_SAY_TIMEOUT_MS,
        maxStdoutBytes: 64 * 1024,
        ...(effectiveSignal === undefined ? {} : { signal: effectiveSignal }),
      })
      if (sayRun.spawnFailed) return { outcome: 'unavailable' }
      if (sayRun.timedOut) return { outcome: 'timeout' }
      if (sayRun.aborted) return { outcome: 'failed' }
      if (sayRun.code !== 0) return { outcome: 'failed' }
      const ffmpegRun = await exec.run(ffmpeg, [
        '-hide_banner',
        '-nostdin',
        '-loglevel',
        'error',
        '-y',
        '-i',
        wavPath,
        '-ac',
        '1',
        '-ar',
        '48000',
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-application',
        'voip',
        '-f',
        'ogg',
        'pipe:1',
      ], {
        timeoutMs: TTS_FFMPEG_TIMEOUT_MS,
        maxStdoutBytes: TTS_MAX_OGG_BYTES + 4096,
        ...(effectiveSignal === undefined ? {} : { signal: effectiveSignal }),
      })
      if (ffmpegRun.spawnFailed) return { outcome: 'unavailable' }
      if (ffmpegRun.timedOut) return { outcome: 'timeout' }
      if (ffmpegRun.aborted) return { outcome: 'failed' }
      if (ffmpegRun.stdoutOverflowed) return { outcome: 'output-invalid' }
      if (ffmpegRun.code !== 0) return { outcome: 'failed' }
      const ogg = ffmpegRun.stdout
      if (ogg.byteLength === 0 || ogg.byteLength > TTS_MAX_OGG_BYTES) return { outcome: 'output-invalid' }
      const magic = String.fromCharCode(ogg[0] ?? 0, ogg[1] ?? 0, ogg[2] ?? 0, ogg[3] ?? 0)
      if (magic !== 'OggS') return { outcome: 'output-invalid' }
      return { outcome: 'ok', ogg }
    } catch {
      log('discord_tts_synthesize_failed', { reason: 'temp-dir' })
      return { outcome: 'failed' }
    } finally {
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch((cause: unknown) => {
          // Stable code only: an fs message embeds the absolute temp path.
          log('discord_tts_temp_cleanup_failed', { code: errorCode(cause) })
        })
      }
    }
  }

  return {
    id: 'say',
    validation: () => validationFor(deps.voice()),
    synthesize,
    takeNotice() {
      if (notice === undefined || noticeConsumed) return undefined
      noticeConsumed = true
      const taken = notice
      notice = undefined
      return taken
    },
  }
}
