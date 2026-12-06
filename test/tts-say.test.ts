/**
 * The `say` engine (ISSUE-7 / PR 11a): voice-catalog parsing, the TTS-1
 * render validation (never compare a voice to itself; catch the listed-but-
 * silently-substituted trap), absolute paths + argv arrays with the answer in
 * a 0600 file (never argv), private temp-dir cleanup on every exit path,
 * timeouts/SIGKILL mapping, and one OGG/Opus 48 kHz mono output.
 *
 * Every process is a fake `ExecFilePort`; no test spawns `say` or ffmpeg.
 */

import { existsSync, statSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { TTS_MAX_OGG_BYTES } from '../src/features/tts.js'
import {
  FFMPEG_CANDIDATES,
  SAY_PATH,
  createSayEngine,
  createSayVoiceCatalog,
  parseSayVoiceCatalog,
  validateSayVoice,
  type ExecFileOutcome,
  type ExecFileOptions,
  type ExecFilePort,
} from '../src/voice/tts-say.js'

const FFMPEG = FFMPEG_CANDIDATES[0] as string

const CATALOG_TEXT = [
  'Ava (Premium)       en_US    # Hello! My name is Ava.',
  'Samantha (English (US)) en_US    # Hello! My name is Samantha.',
  'Samantha (English (US)) en_US    # Hello! My name is Samantha.',
  'Samantha (Enhanced) en_US    # Hello! My name is Samantha.',
  'Samantha            en_US    # Hello! My name is Samantha.',
  'Daniel (English (UK)) en_GB    # Hello! My name is Daniel.',
  '',
].join('\n')

const WAV_BYTES: Readonly<Record<string, string>> = {
  default: 'DEFAULT-WAV',
  'Ava (Premium)': 'DEFAULT-WAV',
  Samantha: 'SAMANTHA-WAV',
  'Samantha (English (US))': 'SAMANTHA-US-WAV',
  'Samantha (Enhanced)': 'SAMANTHA-WAV',
}

interface Run {
  file: string
  args: readonly string[]
  options: ExecFileOptions
}

function outcome(partial: Partial<ExecFileOutcome> = {}): ExecFileOutcome {
  return {
    code: 0,
    stdout: new Uint8Array(),
    stderr: '',
    timedOut: false,
    aborted: false,
    spawnFailed: false,
    stdoutOverflowed: false,
    ...partial,
  }
}

/**
 * A fake process table: `say` answers the catalog, writes a WAV named after
 * the voice for probes/synthesis, and ffmpeg returns a fixed OGG. `scripts`
 * may override any run (to simulate failures/timeouts).
 */
function fakeExec(options: {
  catalog?: string
  catalogFails?: boolean
  ffmpegBytes?: Uint8Array
  onSay?: (args: readonly string[]) => ExecFileOutcome | undefined
  onFfmpeg?: (args: readonly string[]) => ExecFileOutcome | undefined
  onSynthesis?: (args: readonly string[], textPath: string) => Promise<void>
} = {}): { exec: ExecFilePort; runs: Run[]; captured: Array<{ text: string; mode: number }> } {
  const runs: Run[] = []
  const captured: Array<{ text: string; mode: number }> = []
  const ogg = options.ffmpegBytes ?? new Uint8Array([...new TextEncoder().encode('OggS'), ...new Uint8Array(64)])
  const exec: ExecFilePort = {
    async run(file, args, runOptions) {
      runs.push({ file, args, options: runOptions })
      if (file === SAY_PATH) {
        if (args[0] === '-v' && args[1] === '?') {
          if (options.catalogFails === true) return outcome({ code: 1 })
          return outcome({ stdout: new TextEncoder().encode(options.catalog ?? CATALOG_TEXT) })
        }
        const override = options.onSay?.(args)
        if (override !== undefined) return override
        const textIndex = args.indexOf('-f')
        const outIndex = args.indexOf('-o')
        const outPath = outIndex === -1 ? undefined : args[outIndex + 1]
        if (outPath !== undefined) {
          if (textIndex !== -1) {
            const textPath = args[textIndex + 1] ?? ''
            const text = await readFile(textPath, 'utf8')
            captured.push({ text, mode: statSync(textPath).mode & 0o777 })
            if (options.onSynthesis !== undefined) await options.onSynthesis(args, textPath)
            // A synthesis WAV exists so ffmpeg has an input; content is unused.
            await writeFile(outPath, 'SYNTH-WAV')
          } else {
            const voiceIndex = args.indexOf('-v')
            const voice = voiceIndex === -1 ? 'default' : args[voiceIndex + 1] ?? 'default'
            await writeFile(outPath, WAV_BYTES[voice] ?? 'UNKNOWN-WAV')
          }
        }
        return outcome({})
      }
      if (file === FFMPEG) {
        const override = options.onFfmpeg?.(args)
        if (override !== undefined) return override
        return outcome({ stdout: ogg })
      }
      return outcome({ spawnFailed: true })
    },
  }
  return { exec, runs, captured }
}

function existsWith(ffmpeg = true) {
  return (path: string): boolean => path === SAY_PATH || (ffmpeg && path === FFMPEG)
}

function engineFor(
  voice: string,
  exec: ExecFilePort,
  extra: { makeTempDir?: () => Promise<string>; log?: (event: string, detail?: unknown) => void } = {},
) {
  return createSayEngine({
    voice: () => voice,
    exec,
    exists: existsWith(),
    ...(extra.makeTempDir === undefined ? {} : { makeTempDir: extra.makeTempDir }),
    ...(extra.log === undefined ? {} : { log: extra.log }),
  })
}

describe('say voice catalog', () => {
  it('parses say -v ? lines with parenthesised names and duplicate lines, and tolerates catalog failure', async () => {
    expect(parseSayVoiceCatalog(CATALOG_TEXT)).toEqual([
      'Ava (Premium)',
      'Samantha (English (US))',
      'Samantha (Enhanced)',
      'Samantha',
      'Daniel (English (UK))',
    ])
    // Garbage lines are ignored, never a throw.
    expect(parseSayVoiceCatalog('not a catalog line\n\n')).toEqual([])
    // A failed catalog spawn degrades to `undefined` (no `-v`), never throws.
    const failing = fakeExec({ catalogFails: true })
    const catalog = createSayVoiceCatalog({ exec: failing.exec, exists: existsWith() })
    await expect(catalog()).resolves.toBeUndefined()
    // The catalog is spawned at most once (lazy, cached).
    const ok = fakeExec()
    const cached = createSayVoiceCatalog({ exec: ok.exec, exists: existsWith() })
    await cached()
    await cached()
    expect(ok.runs.filter(run => run.args[0] === '-v' && run.args[1] === '?')).toHaveLength(1)
  })
})

describe('say voice validation (TTS-1)', () => {
  it('validates the configured voice against say -v ? and refuses a listed-but-silently-substituted voice instead of speaking in the default voice', async () => {
    // The canonical trap: `Samantha (Enhanced)` is LISTED but renders the
    // compact base voice byte-for-byte. Quality tier is never evidence.
    const substituted = fakeExec()
    const bad = await createSayEngine({
      voice: () => 'Samantha (Enhanced)',
      exec: substituted.exec,
      exists: existsWith(),
    }).validation()
    expect(bad).toEqual({
      status: 'silently-substituted',
      requested: 'Samantha (Enhanced)',
      effectiveVoice: undefined,
    })
    // ...and the engine then speaks the OS default: one `-v`-free synthesis
    // (the substituted voice is never passed).
    await createSayEngine({
      voice: () => 'Samantha (Enhanced)',
      exec: substituted.exec,
      exists: existsWith(),
    }).synthesize('The enhanced voice must not be used.')
    const synthesisRun = substituted.runs.find(run => run.args.includes('-f'))
    expect(synthesisRun).toBeDefined()
    expect(synthesisRun?.args).not.toContain('-v')
    // The validation itself never compares the voice to itself: `Ava
    // (Premium)` renders identically to the OS default and is accepted.
    const ava = fakeExec()
    const good = await validateSayVoice('Ava (Premium)', parseSayVoiceCatalog(CATALOG_TEXT), {
      exec: ava.exec,
      exists: existsWith(),
    })
    expect(good).toEqual({ status: 'validated', requested: 'Ava (Premium)', effectiveVoice: 'Ava (Premium)' })
  })

  it('falls back to the OS default with one actionable line when the configured voice is absent from the catalog', async () => {
    const fake = fakeExec()
    const engine = createSayEngine({
      voice: () => 'Nope Voice',
      exec: fake.exec,
      exists: existsWith(),
    })
    const validation = await engine.validation()
    expect(validation.status).toBe('missing')
    expect(validation.effectiveVoice).toBeUndefined()
    // The actionable copy is surfaced once as a consumed notice.
    expect(engine.takeNotice()).toEqual({ kind: 'voice-unavailable', voice: 'Nope Voice' })
    expect(engine.takeNotice()).toBeUndefined()
    const synthesized = await engine.synthesize('Hello there.')
    expect(synthesized.outcome).toBe('ok')
    const synthesisRun = fake.runs.find(run => run.args.includes('-f'))
    expect(synthesisRun?.args).not.toContain('-v')
  })

  it('never compares a non-tier voice to its own base name (self-anchor regression)', async () => {
    const fake = fakeExec()
    const validation = await validateSayVoice('Samantha', parseSayVoiceCatalog(CATALOG_TEXT), {
      exec: fake.exec,
      exists: existsWith(),
    })
    // Distinct from the OS default render => validated (the old anchor rule
    // compared Samantha to Samantha and produced a false "substituted").
    expect(validation).toEqual({ status: 'validated', requested: 'Samantha', effectiveVoice: 'Samantha' })
    const probeRuns = fake.runs.filter(run => run.file === SAY_PATH && !run.args.includes('-f'))
    const explicitSamantha = probeRuns.filter(run => run.args[0] === '-v' && run.args[1] === 'Samantha')
    expect(explicitSamantha).toHaveLength(1)
  })

  it('validates Samantha (English (US)) distinctly and honours a tier voice that really renders', async () => {
    const fake = fakeExec()
    const localized = await validateSayVoice('Samantha (English (US))', parseSayVoiceCatalog(CATALOG_TEXT), {
      exec: fake.exec,
      exists: existsWith(),
    })
    expect(localized.status).toBe('validated')
    // A base-name request resolves through the catalog (name presence).
    const base = fakeExec()
    const byBase = await validateSayVoice('Samantha', parseSayVoiceCatalog(CATALOG_TEXT), {
      exec: base.exec,
      exists: existsWith(),
    })
    expect(byBase.status).toBe('validated')
  })
})

describe('say synthesis', () => {
  it('spawns absolute say/ffmpeg paths with argv arrays and no shell, writing text to a 0600 file instead of argv', async () => {
    const fake = fakeExec()
    const engine = engineFor('Ava (Premium)', fake.exec)
    const secret = 'The deployment finished cleanly; token=sk-not-in-argv.'
    const result = await engine.synthesize(secret)
    expect(result.outcome).toBe('ok')

    const synthesisRun = fake.runs.find(run => run.args.includes('-f'))
    expect(synthesisRun?.file).toBe('/usr/bin/say')
    expect(Array.isArray(synthesisRun?.args)).toBe(true)
    // The answer text never appears in argv (world-readable process list).
    expect(synthesisRun?.args.join(' ')).not.toContain('sk-not-in-argv')
    const textPath = synthesisRun?.args[synthesisRun.args.indexOf('-f') + 1] ?? ''
    expect(textPath.endsWith('speech.txt')).toBe(true)
    // The 0600 file carried the exact text.
    expect(fake.captured[0]).toEqual({ text: secret, mode: 0o600 })

    const ffmpegRun = fake.runs.find(run => run.file === FFMPEG)
    expect(ffmpegRun?.args).toEqual([
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-i',
      expect.stringContaining('speech.wav') as unknown as string,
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
    ])
    expect(ffmpegRun?.options.maxStdoutBytes).toBe(TTS_MAX_OGG_BYTES + 4096)
  })

  it('removes the private temp directory on success, failure, and timeout', async () => {
    const modes: Array<{ onSay: (args: readonly string[]) => ExecFileOutcome | undefined; ok: boolean }> = [
      { onSay: () => undefined, ok: true },
      { onSay: () => outcome({ code: 1 }), ok: false },
      { onSay: () => outcome({ timedOut: true }), ok: false },
      { onSay: () => outcome({ aborted: true }), ok: false },
    ]
    for (const { onSay, ok } of modes) {
      let madeDir = ''
      const fake = fakeExec({ onSay })
      const engine = createSayEngine({
        voice: () => 'Ava (Premium)',
        exec: fake.exec,
        exists: existsWith(),
        makeTempDir: async () => {
          madeDir = await mkdtemp(join(tmpdir(), 'dsh-tts-test-'))
          return madeDir
        },
      })
      const result = await engine.synthesize('Clean up after yourself.')
      if (ok) expect(result.outcome).toBe('ok')
      else expect(result.outcome).not.toBe('ok')
      expect(madeDir).not.toBe('')
      expect(existsSync(madeDir)).toBe(false)
    }
  })

  it('enforces say and ffmpeg timeouts, the OGG byte cap, and maps missing binaries to unavailable', async () => {
    // say timeout, ffmpeg timeout.
    const sayTimeout = await engineFor('Ava (Premium)', fakeExec({ onSay: () => outcome({ timedOut: true }) }).exec).synthesize('x')
    expect(sayTimeout).toEqual({ outcome: 'timeout' })
    const ffTimeout = await engineFor('Ava (Premium)', fakeExec({ onFfmpeg: () => outcome({ timedOut: true }) }).exec).synthesize('x')
    expect(ffTimeout).toEqual({ outcome: 'timeout' })
    // Missing binaries.
    const noSay = createSayEngine({ voice: () => 'Ava (Premium)', exec: fakeExec().exec, exists: () => false })
    expect(await noSay.synthesize('x')).toEqual({ outcome: 'unavailable' })
    const noFfmpeg = createSayEngine({ voice: () => 'Ava (Premium)', exec: fakeExec().exec, exists: path => path === SAY_PATH })
    expect(await noFfmpeg.synthesize('x')).toEqual({ outcome: 'unavailable' })
    // Oversized stdout (bounded kill) and over-cap output.
    const overflow = await engineFor('Ava (Premium)', fakeExec({ onFfmpeg: () => outcome({ stdoutOverflowed: true }) }).exec).synthesize('x')
    expect(overflow).toEqual({ outcome: 'output-invalid' })
    const huge = new Uint8Array(TTS_MAX_OGG_BYTES + 1)
    huge.set(new TextEncoder().encode('OggS'))
    const overCap = await engineFor('Ava (Premium)', fakeExec({ ffmpegBytes: huge }).exec).synthesize('x')
    expect(overCap).toEqual({ outcome: 'output-invalid' })
    // Non-Ogg output is invalid, never uploaded.
    const notOgg = await engineFor('Ava (Premium)', fakeExec({ ffmpegBytes: new TextEncoder().encode('RIFF') }).exec)
      .synthesize('x')
    expect(notOgg).toEqual({ outcome: 'output-invalid' })
  })

  it('produces one 48 kHz mono OGG/Opus starting with OggS for a short reply', async () => {
    // The measured 34.9 KB fixture for the 8.46 s paragraph.
    const fixture = new Uint8Array(34_900)
    fixture.set(new TextEncoder().encode('OggS'))
    const fake = fakeExec({ ffmpegBytes: fixture })
    const engine = engineFor('Ava (Premium)', fake.exec)
    const result = await engine.synthesize('Sure — the deployment finished cleanly at four fifteen.')
    expect(result.outcome).toBe('ok')
    if (result.outcome !== 'ok') return
    expect(String.fromCharCode(...result.ogg.slice(0, 4))).toBe('OggS')
    expect(result.ogg.byteLength).toBe(34_900)
    expect(result.ogg.byteLength).toBeLessThanOrEqual(TTS_MAX_OGG_BYTES)
    const ffmpegRun = fake.runs.find(run => run.file === FFMPEG)
    expect(ffmpegRun?.args).toContain('48000')
    expect(ffmpegRun?.args).toContain('1')
  })
})
