/**
 * Voice decode port (ISSUE-6 / #10). The decoder must produce the host's
 * EXACT canonical 16 kHz mono PCM16 WAV layout (44-byte header; RIFF size
 * len-8; data@36 size len-44), never a ffmpeg-muxed WAV (0xFFFFFFFF sizes,
 * LIST chunk at 36). Decode is raw s16le PCM at -t 121 and >120 s is refused,
 * never truncated. The real-ffmpeg tests run on this Mac and record their
 * evidence; the rest use a fake exec port.
 */

import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import {
  FFMPEG_ARGS,
  FFMPEG_CANDIDATES,
  MAX_AUDIO_SECONDS,
  buildCanonicalWav,
  createFfmpegDecodePort,
  createNodeExecFilePort,
  validateCanonicalWav,
  type ExecFilePort,
  type ExecFileRequest,
} from '../src/features/voice-decode.js'

const SAMPLE_RATE = 16_000
const BYTES_PER_SECOND = SAMPLE_RATE * 2

/** PCM16 silence of `seconds` (deterministic bytes for the header tests). */
function silence(seconds: number): Uint8Array {
  return new Uint8Array(Math.round(seconds * BYTES_PER_SECOND))
}

/** Minimal fake exec port that records its request and returns a scripted result. */
interface ScriptedExecResult {
  code: number | null
  stdout?: Uint8Array
  stderr?: string
  timedOut?: boolean
  overflow?: boolean
  aborted?: boolean
}

function fakeExec(result: (request: ExecFileRequest) => ScriptedExecResult | Promise<ScriptedExecResult>): ExecFilePort & { calls: ExecFileRequest[] } {
  const calls: ExecFileRequest[] = []
  const exec = (async (request: ExecFileRequest) => {
    calls.push(request)
    const scripted = await result(request)
    return {
      code: scripted.code,
      stdout: scripted.stdout ?? new Uint8Array(),
      stderr: scripted.stderr ?? '',
      timedOut: scripted.timedOut ?? false,
      overflow: scripted.overflow ?? false,
      aborted: scripted.aborted ?? false,
    }
  }) as ExecFilePort & { calls: ExecFileRequest[] }
  exec.calls = calls
  return exec
}

function executable(): (candidate: string) => boolean {
  return () => true
}

async function findFfmpeg(): Promise<string | undefined> {
  for (const candidate of FFMPEG_CANDIDATES) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch { /* try the next absolute candidate */ }
  }
  return undefined
}

const ffmpegPath = await findFfmpeg()

function run(file: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg fixture failed (${String(code)}): ${stderr.slice(-400)}`))
    })
  })
}

const fixtures: string[] = []
async function makeOgg(seconds: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-voice-decode-'))
  fixtures.push(dir)
  const out = path.join(dir, `fixture-${String(seconds)}s.ogg`)
  if (ffmpegPath === undefined) throw new Error('ffmpeg unavailable')
  await run(ffmpegPath, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${String(seconds)}`,
    '-c:a', 'libopus', '-b:a', '16k', out,
  ])
  return out
}

afterAll(async () => {
  for (const dir of fixtures.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('canonical WAV assembly (host layout)', () => {
  it('builds exactly the 44-byte header the host validateWave accepts', () => {
    const pcm = silence(2)
    const wav = buildCanonicalWav(pcm)
    expect(wav.byteLength).toBe(44 + pcm.byteLength)
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF')
    expect(new DataView(wav.buffer).getUint32(4, true)).toBe(wav.byteLength - 8)
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe('WAVE')
    expect(String.fromCharCode(...wav.subarray(12, 16))).toBe('fmt ')
    const view = new DataView(wav.buffer)
    expect(view.getUint32(16, true)).toBe(16)
    expect(view.getUint16(20, true)).toBe(1) // PCM
    expect(view.getUint16(22, true)).toBe(1) // mono
    expect(view.getUint32(24, true)).toBe(SAMPLE_RATE)
    expect(view.getUint32(28, true)).toBe(BYTES_PER_SECOND)
    expect(view.getUint16(32, true)).toBe(2) // block align
    expect(view.getUint16(34, true)).toBe(16) // bits
    expect(String.fromCharCode(...wav.subarray(36, 40))).toBe('data')
    expect(view.getUint32(40, true)).toBe(wav.byteLength - 44)
    expect(validateCanonicalWav(wav)).toEqual({ ok: true, seconds: 2 })
  })

  it('rejects wrong headers, an odd data length, and >120 s (exactly 120.0 is valid)', () => {
    const wav = buildCanonicalWav(silence(2))
    const wrongMagic = wav.slice()
    wrongMagic[0] = 0x58 // 'X'
    expect(validateCanonicalWav(wrongMagic)).toEqual({ ok: false, reason: 'invalid-wav' })

    const odd = buildCanonicalWav(new Uint8Array(32_001))
    expect(validateCanonicalWav(odd)).toEqual({ ok: false, reason: 'invalid-wav' })

    expect(validateCanonicalWav(buildCanonicalWav(silence(120)))).toEqual({ ok: true, seconds: 120 })
    expect(validateCanonicalWav(buildCanonicalWav(silence(120.5)))).toEqual({ ok: false, reason: 'too-long' })
    expect(MAX_AUDIO_SECONDS).toBe(120)
  })
})

describe('createFfmpegDecodePort (fake exec)', () => {
  it('spawns the first existing absolute ffmpeg candidate with fixed argv and no shell', async () => {
    const pcm = silence(2)
    const exec = fakeExec(() => ({ code: 0, stdout: pcm }))
    const port = createFfmpegDecodePort({
      candidates: ['/first/ffmpeg', '/second/ffmpeg'],
      isExecutable: candidate => candidate === '/second/ffmpeg',
      exec,
    })
    const result = await port.decode(new Uint8Array([1, 2, 3]))
    expect(result.outcome).toBe('decoded')
    expect(exec.calls).toHaveLength(1)
    const request = exec.calls[0]
    expect(request?.file).toBe('/second/ffmpeg')
    // Fixed argv array (no shell string), raw s16le output, capped at 121 s.
    expect(Array.isArray(request?.args)).toBe(true)
    expect(request?.args).toEqual(FFMPEG_ARGS)
    for (const flag of ['-nostdin', '-protocol_whitelist', '-i', 'pipe:0', '-ac', '1', '-ar', '16000',
      '-acodec', 'pcm_s16le', '-f', 's16le', '-t', '121', 'pipe:1']) {
      expect(request?.args).toContain(flag)
    }
    // Raw s16le only: no WAV muxer output (the host rejects pipe-muxed WAV).
    expect(request?.args).not.toContain('wav')
    expect(request?.input).toEqual(new Uint8Array([1, 2, 3]))
    expect(request?.env).toEqual({ PATH: '/usr/bin:/bin' })
    if (result.outcome === 'decoded') {
      expect(validateCanonicalWav(result.wav)).toEqual({ ok: true, seconds: 2 })
    }
  })

  it('refuses >120 s from the actual PCM instead of truncating it', async () => {
    // 121 s is exactly what -t 121 can emit: the port must refuse, not hand
    // the host a silently shortened recording.
    const exec = fakeExec(() => ({ code: 0, stdout: silence(121) }))
    const port = createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec })
    expect(await port.decode(new Uint8Array([1]))).toEqual({ outcome: 'too-long' })
  })

  it('maps a non-zero exit to unsupported-codec or failed, never a throw', async () => {
    const unsupported = fakeExec(() => ({ code: 1, stderr: 'Invalid data found when processing input' }))
    expect(await createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec: unsupported })
      .decode(new Uint8Array([1]))).toEqual({ outcome: 'unsupported-codec' })

    const failed = fakeExec(() => ({ code: 1, stderr: 'some other failure' }))
    expect(await createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec: failed })
      .decode(new Uint8Array([1]))).toEqual({ outcome: 'failed' })

    const threw: ExecFilePort = () => Promise.reject(new Error('spawn EACCES'))
    expect(await createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec: threw })
      .decode(new Uint8Array([1]))).toEqual({ outcome: 'failed' })
  })

  it('enforces the decoded byte cap and reports a failure instead of a partial WAV', async () => {
    const exec = fakeExec(() => ({ code: 0, overflow: true, stdout: new Uint8Array(8) }))
    const port = createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec })
    expect(await port.decode(new Uint8Array([1]))).toEqual({ outcome: 'failed' })

    const empty = fakeExec(() => ({ code: 0, stdout: new Uint8Array() }))
    expect(await createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec: empty })
      .decode(new Uint8Array([1]))).toEqual({ outcome: 'failed' })
  })

  it('maps timeout and abort results and reports unavailable when no candidate binary exists', async () => {
    const timedOut = fakeExec(() => ({ code: null, timedOut: true }))
    expect(await createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec: timedOut })
      .decode(new Uint8Array([1]))).toEqual({ outcome: 'timeout' })

    const controller = new AbortController()
    const aborted = fakeExec(() => ({ code: null, aborted: true }))
    controller.abort()
    expect(await createFfmpegDecodePort({ candidates: ['/ffmpeg'], isExecutable: executable(), exec: aborted })
      .decode(new Uint8Array([1]), { signal: controller.signal })).toEqual({ outcome: 'aborted' })

    const exec = fakeExec(() => ({ code: 0, stdout: silence(1) }))
    const none = createFfmpegDecodePort({ candidates: ['/nope/ffmpeg'], isExecutable: () => false, exec })
    expect(await none.decode(new Uint8Array([1]))).toEqual({ outcome: 'unavailable' })
    expect(exec.calls).toHaveLength(0)
  })
})

describe('real ffmpeg integration', () => {
  it('decodes a generated OGG into the host-exact canonical WAV', async () => {
    if (ffmpegPath === undefined) {
      console.warn('[voice-decode] ffmpeg not found; real-decode test skipped')
      return
    }
    const ogg = await makeOgg(2)
    const bytes = new Uint8Array(await readFile(ogg))
    const port = createFfmpegDecodePort()
    const result = await port.decode(bytes)
    expect(result.outcome).toBe('decoded')
    if (result.outcome !== 'decoded') return
    const validation = validateCanonicalWav(result.wav)
    expect(validation.ok).toBe(true)
    if (!validation.ok) return
    expect(validation.seconds).toBeGreaterThan(1.8)
    expect(validation.seconds).toBeLessThan(2.2)
    expect(result.wav.byteLength).toBe(44 + Math.round(validation.seconds * BYTES_PER_SECOND))
    // Evidence for the PR: exact binary + argv + produced layout.
    console.log('[voice-decode evidence]', JSON.stringify({
      ffmpeg: ffmpegPath,
      argv: FFMPEG_ARGS,
      inputBytes: bytes.byteLength,
      wavBytes: result.wav.byteLength,
      audioSeconds: validation.seconds,
      dataAt: 36,
      riffSize: result.wav.byteLength - 8,
      dataSize: result.wav.byteLength - 44,
    }))
  }, 30_000)

  it('refuses a generated 130 s recording (no truncation)', async () => {
    if (ffmpegPath === undefined) {
      console.warn('[voice-decode] ffmpeg not found; real 130 s test skipped')
      return
    }
    const ogg = await makeOgg(130)
    const bytes = new Uint8Array(await readFile(ogg))
    const result = await createFfmpegDecodePort().decode(bytes)
    console.log('[voice-decode evidence] 130s input ->', JSON.stringify({ outcome: result.outcome }))
    expect(result).toEqual({ outcome: 'too-long' })
  }, 60_000)

  it('kills a hung child process group on timeout and reports it (real process)', async () => {
    // Exercised through the production exec port directly so the kill path is
    // real (a hung /bin/sleep), not a fake value.
    const exec = createNodeExecFilePort()
    const spawnedPids: number[] = []
    const started = Date.now()
    const result = await exec({
      file: '/bin/sleep',
      args: ['30'],
      timeoutMs: 100,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
      env: { PATH: '/usr/bin:/bin' },
      input: new Uint8Array(),
      onSpawn: pid => { spawnedPids.push(pid) },
    })
    expect(result.timedOut).toBe(true)
    expect(result.code).toBeNull()
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(spawnedPids).toHaveLength(1)
    const pid = spawnedPids[0] ?? -1
    // The child (process-group leader) must be dead, not leaked.
    let alive = true
    try { process.kill(pid, 0) } catch { alive = false }
    expect(alive).toBe(false)
  })
})
