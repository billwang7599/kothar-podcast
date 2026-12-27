// The two voices an episode can be read in, both on this computer:
// - natural: Kokoro (https://huggingface.co/hexgrad/Kokoro-82M), a small open voice model (Apache 2.0). kokoro-js is
//   installed with npm into the extension's own folder, and the model downloaded from Hugging Face, the first time;
//   both are shared by every space. It runs in a process of its own (kokoro-worker.mjs), on Node.
// - mac: macOS's own `say`, with no download, which sounds flatter. Used when natural voices are off, or can't be
//   installed (no npm, as in the packaged app on a computer without Node.js).
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ExtensionHost } from '@kothar/extension-api'
import { runCommand } from './commands.ts'
import { KOKORO_WORKER_SOURCE } from './kokoro-worker-source.ts'
import type { Host } from './script.ts'

export type SpeakJob = { text: string; host: Host; out: string }
// download: the model coming down (progress 0 to 1); install: the voice's code being installed (no progress);
// speaking: a line done (progress: lines done / lines).
export type VoiceProgress = { phase: 'install' | 'download' | 'speaking'; progress?: number }
export type Voice = {
  id: 'natural' | 'mac'
  speak(jobs: SpeakJob[], report: (p: VoiceProgress) => void, signal: AbortSignal): Promise<void>
}
export type Voices = { natural: Voice; mac: Voice }

// Thrown when natural voices can't be set up on this computer at all, so the episode falls back to the Mac's.
export class VoiceUnavailable extends Error {}

export const KOKORO_PACKAGE = 'kokoro-js@1.2.1'
export const KOKORO_MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX'
// 8-bit weights: about 90 MB (with the voices and the code that runs it, about 330 MB on disk), and close to the full
// model's sound for speech.
export const KOKORO_DTYPE = 'q8'
export const KOKORO_VOICES: Record<Host, string> = { A: 'af_heart', B: 'am_michael' }

// Mac voices in order of preference for each host: the newer, fuller ones first, then the ones every Mac has.
const MAC_VOICES: Record<Host, string[]> = {
  A: ['Ava (Premium)', 'Ava (Enhanced)', 'Zoe (Premium)', 'Zoe (Enhanced)', 'Samantha (Enhanced)', 'Ava', 'Samantha', 'Karen'],
  B: ['Evan (Premium)', 'Evan (Enhanced)', 'Tom (Enhanced)', 'Daniel (Enhanced)', 'Evan', 'Daniel', 'Tom', 'Fred'],
}

const MINUTE = 60_000

/** The voices on this computer, kept under dir (the extension's own folder, shared by every space). */
export function createVoices(host: ExtensionHost, dir: string): Voices {
  const kokoroDir = join(dir, 'kokoro')
  let macPick: Promise<Record<Host, string | undefined>> | undefined

  const macVoices = () =>
    (macPick ??= host.run('/usr/bin/say', ['-v', '?'], { timeoutMs: MINUTE }).then(({ stdout }) => {
      // "Ava (Premium)       en_US    # Hello…": the name runs up to the locale.
      const names = new Set(stdout.split('\n').map((l) => l.match(/^(.+?)\s{2,}[a-z]{2}_[A-Z]{2}/)?.[1]?.trim()).filter(Boolean))
      const pick = (host: Host) => MAC_VOICES[host].find((v) => names.has(v))
      return { A: pick('A'), B: pick('B') }
    }))

  const mac: Voice = {
    id: 'mac',
    async speak(jobs, report, signal) {
      if (process.platform !== 'darwin') throw new VoiceUnavailable('The built-in voices need macOS')
      const voices = await macVoices()
      for (const [index, job] of jobs.entries()) {
        if (signal.aborted) throw new Error('Stopped')
        const text = `${job.out}.txt`
        writeFileSync(text, job.text)
        const voice = voices[job.host]
        const args = [...(voice ? ['-v', voice] : []), '-f', text, '-o', job.out, '--file-format=WAVE', '--data-format=LEI16@24000']
        const { code, stderr } = await runCommand(host, '/usr/bin/say', args, { cwd: dirname(job.out), timeoutMs: 5 * MINUTE, signal })
        if (code !== 0) throw new Error(`The Mac's voice failed: ${stderr.trim() || `exit ${code}`}`)
        report({ phase: 'speaking', progress: (index + 1) / jobs.length })
      }
    },
  }

  const modules = join(kokoroDir, 'node_modules')
  const models = join(kokoroDir, 'models')
  // Written once the model has loaded: until then, a download that was cut short may have left half a file.
  const modelReady = join(kokoroDir, 'model-ready')

  // npm writes .package-lock.json last, so an install that was cut short has none.
  const installed = () => existsSync(join(modules, 'kokoro-js', 'package.json')) && existsSync(join(modules, '.package-lock.json'))

  const install = async (signal: AbortSignal) => {
    rmSync(modules, { recursive: true, force: true })
    mkdirSync(kokoroDir, { recursive: true })
    if (!existsSync(join(kokoroDir, 'package.json'))) writeFileSync(join(kokoroDir, 'package.json'), '{ "private": true }\n')
    const args = ['install', '--no-audit', '--no-fund', '--loglevel=error', KOKORO_PACKAGE]
    const { code, stderr } = await runCommand(host, 'npm', args, { cwd: kokoroDir, timeoutMs: 20 * MINUTE, signal })
    // A command that isn't there comes back with no exit code, and Kothar's own words for it (once Node's ENOENT).
    if (code === null && /ENOENT|couldn.t find/.test(stderr)) throw new VoiceUnavailable('Natural voices need npm (part of Node.js), which isn’t installed')
    if (code !== 0 && isOffline(stderr)) throw new Error(OFFLINE)
    if (code !== 0) throw new Error(`Couldn’t install the natural voices: ${stderr.trim().split('\n').at(-1) || `exit ${code}`}`)
    prune(join(modules, 'onnxruntime-node', 'bin'))
  }

  // Reads the lines aloud in the worker, a process of its own (kokoro-worker.mjs says what it prints).
  const readAloud = async (jobs: SpeakJob[], report: (p: VoiceProgress) => void, signal: AbortSignal) => {
    // A fresh copy beside kokoro-js, so it imports the installed packages.
    const worker = join(kokoroDir, 'worker.mjs')
    writeFileSync(worker, KOKORO_WORKER_SOURCE)
    const jobFile = join(kokoroDir, `job-${host.now().getTime()}.json`)
    const lines = jobs.map((j) => ({ text: j.text, voice: KOKORO_VOICES[j.host], out: j.out }))
    writeFileSync(jobFile, JSON.stringify({ cacheDir: models, model: KOKORO_MODEL, dtype: KOKORO_DTYPE, lines }))
    let failed: string | undefined
    const onMessage = (message: { type?: string; progress?: number; index?: number; message?: string }) => {
      if (message.type === 'download') report({ phase: 'download', progress: message.progress })
      else if (message.type === 'ready') writeFileSync(modelReady, '')
      else if (message.type === 'line') report({ phase: 'speaking', progress: ((message.index ?? 0) + 1) / jobs.length })
      else if (message.type === 'error') failed = message.message
    }
    try {
      // Node runs it: Node itself under `npm run dev`, Electron's own as Node in the app.
      const options = { cwd: kokoroDir, env: { ELECTRON_RUN_AS_NODE: '1' }, signal, onOutput: jsonLines(onMessage) }
      const { code, stderr } = await runCommand(host, process.execPath, [worker, jobFile], options)
      if (code === 0) return
      if (!existsSync(modelReady) && isOffline(`${failed} ${stderr}`)) throw new Error(OFFLINE)
      throw new Error(`The natural voice failed: ${failed ?? (stderr.trim().split('\n').at(-1) || `exit ${code}`)}`)
    } finally {
      rmSync(jobFile, { force: true })
      if (!existsSync(modelReady)) rmSync(models, { recursive: true, force: true })
    }
  }

  const natural: Voice = {
    id: 'natural',
    async speak(jobs, report, signal) {
      if (!installed()) {
        report({ phase: 'install' })
        await install(signal)
      }
      await readAloud(jobs, report, signal)
    },
  }

  return { natural, mac }
}

const OFFLINE = 'Couldn’t download the voices. Check your connection, then try again.'
// What npm, Node and the model's download say when they can't reach the internet.
const isOffline = (error: string) => /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|fetch failed/.test(error)

/** Deletes the scripts older versions, or a crash, left behind in the voices' folder. */
export function clearLeftScripts(dir: string) {
  const kokoroDir = join(dir, 'kokoro')
  if (!existsSync(kokoroDir)) return
  for (const name of readdirSync(kokoroDir)) if (/^job-\d+\.json$/.test(name)) rmSync(join(kokoroDir, name), { force: true })
}

// Calls back with each line of output that's JSON, whole however its chunks were cut.
function jsonLines(onMessage: (message: object) => void) {
  let buffer = ''
  return (chunk: string) => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()!
    for (const line of lines) {
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message && typeof message === 'object') onMessage(message)
    }
  }
}

/**
 * ONNX Runtime ships its engine for every system (bin/napi-v3/<platform>/<arch>, about 210 MB); only this computer's is
 * ever loaded, so the others go, about 180 MB.
 */
export function prune(bin: string, platform: string = process.platform, arch: string = process.arch) {
  if (!existsSync(bin)) return
  for (const napi of readdirSync(bin)) {
    const platforms = join(bin, napi)
    if (!existsSync(join(platforms, platform, arch))) continue
    for (const p of readdirSync(platforms)) {
      if (p !== platform) rmSync(join(platforms, p), { recursive: true, force: true })
      else for (const a of readdirSync(join(platforms, p))) if (a !== arch) rmSync(join(platforms, p, a), { recursive: true, force: true })
    }
  }
}

/** The episode squeezed from WAV to AAC (.m4a) with macOS's afconvert, about a tenth the size; elsewhere it stays WAV. */
export async function encode(host: ExtensionHost, wav: string, m4a: string, signal: AbortSignal): Promise<'m4a' | 'wav'> {
  if (process.platform !== 'darwin') return 'wav'
  const { code } = await runCommand(host, '/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '64000', wav, m4a], { cwd: dirname(wav), timeoutMs: 5 * MINUTE, signal })
  return code === 0 && existsSync(m4a) ? 'm4a' : 'wav'
}
