import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionHost, ExtensionProcess } from '@kothar/extension-api'
import { until } from '@kothar/core/test-wait'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearLeftScripts, createVoices, VoiceUnavailable, type VoiceProgress } from './voices.ts'

let dir: string
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'kothar-voices-'))))
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

// A host whose commands the test ends: each one started, with what it prints and how it exits. Stopping one ends it.
function fakeHost() {
  type Command = { command: string; args: string[]; stopped: boolean; print: (message: object) => void; exit: (code: number | null, stderr?: string) => void }
  const started: Command[] = []
  const host = {
    now: () => new Date(),
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawn: async (command: string, args: string[]): Promise<ExtensionProcess> => {
      let output = (_: string) => {}
      let exited = (_code: number | null, _stderr: string) => {}
      const one: Command = {
        command,
        args,
        stopped: false,
        print: (message) => output(`${JSON.stringify(message)}\n`),
        exit: (code, stderr = '') => exited(code, stderr),
      }
      started.push(one)
      return {
        onOutput: (listener) => void (output = listener),
        onExit: (listener) => void (exited = listener),
        stop: () => {
          one.stopped = true
          one.exit(null)
        },
      }
    },
  } as unknown as ExtensionHost
  return { host, started }
}

const kokoro = (...path: string[]) => join(dir, 'kokoro', ...path)
const pretendInstalled = () => {
  mkdirSync(kokoro('node_modules', 'kokoro-js'), { recursive: true })
  writeFileSync(kokoro('node_modules', 'kokoro-js', 'package.json'), '{}')
  writeFileSync(kokoro('node_modules', '.package-lock.json'), '{}')
}
const jobs = () => [{ text: 'Hello', host: 'A' as const, out: join(dir, '0.wav') }]

function speak(which: 'natural' | 'mac' = 'natural') {
  const { host, started } = fakeHost()
  const controller = new AbortController()
  const reports: VoiceProgress[] = []
  const done = createVoices(host, dir)[which].speak(jobs(), (p) => reports.push(p), controller.signal)
  done.catch(() => {})
  return { host, started, reports, done, stop: () => controller.abort() }
}

it('Stop ends the voices’ install, and what it left half done is installed afresh next time', async () => {
  const first = speak()
  await until(() => first.started.length === 1)
  expect(first.started[0]!.command).toBe('npm')
  mkdirSync(kokoro('node_modules', 'kokoro-js'), { recursive: true })
  writeFileSync(kokoro('node_modules', 'kokoro-js', 'package.json'), '{}')
  first.stop()
  await expect(first.done).rejects.toThrow('Stopped')
  expect(first.started[0]!.stopped).toBe(true)

  const again = speak()
  await until(() => again.started.length === 1)
  expect(again.started[0]!.command).toBe('npm')
  pretendInstalled()
  again.started[0]!.exit(0)
  await until(() => again.started.length === 2)
  again.started[1]!.exit(0)
  await again.done
})

it('Stop ends the model’s download, and half a model isn’t kept; one that loaded is', async () => {
  pretendInstalled()
  const first = speak()
  await until(() => first.started.length === 1)
  mkdirSync(kokoro('models'))
  first.started[0]!.print({ type: 'download', progress: 0.4 })
  expect(first.reports).toEqual([{ phase: 'download', progress: 0.4 }])
  first.stop()
  await expect(first.done).rejects.toThrow('Stopped')
  expect(first.started[0]!.stopped).toBe(true)
  expect(existsSync(kokoro('models'))).toBe(false)

  const again = speak()
  await until(() => again.started.length === 1)
  mkdirSync(kokoro('models'))
  again.started[0]!.print({ type: 'ready' })
  again.stop()
  await expect(again.done).rejects.toThrow('Stopped')
  expect(existsSync(kokoro('models'))).toBe(true)
})

it('Stop ends the line the Mac’s voice is speaking', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  const t = speak('mac')
  await until(() => t.started.length === 1)
  t.stop()
  await expect(t.done).rejects.toThrow('Stopped')
  expect(t.started[0]!.stopped).toBe(true)
})

it('falls back to the Mac’s voices when npm isn’t there, by Kothar’s words for it or Node’s', async () => {
  for (const words of ['Kothar couldn’t find npm.', 'spawn npm ENOENT']) {
    const t = speak()
    await until(() => t.started.length === 1)
    t.started[0]!.exit(null, words)
    await expect(t.done).rejects.toThrow(VoiceUnavailable)
  }
})

const jobFiles = () => readdirSync(kokoro()).filter((name) => name.startsWith('job-'))

it('leaves no copy of the script behind, whether the voice finishes, fails or is stopped', async () => {
  pretendInstalled()
  for (const end of ['finish', 'fail', 'stop'] as const) {
    const t = speak()
    await until(() => t.started.length === 1)
    expect(jobFiles()).toHaveLength(1)
    if (end === 'stop') t.stop()
    else t.started[0]!.exit(end === 'finish' ? 0 : 1, 'broken')
    await t.done.catch(() => {})
    expect(jobFiles()).toEqual([])
  }
  // What an older version left goes too, and nothing else.
  writeFileSync(kokoro('job-1766700000000.json'), '{}')
  clearLeftScripts(dir)
  expect(readdirSync(kokoro())).toEqual(expect.arrayContaining(['node_modules', 'worker.mjs']))
  expect(jobFiles()).toEqual([])
})

it('says to check the connection when the voices can’t be downloaded', async () => {
  const plain = 'Couldn’t download the voices. Check your connection, then try again.'
  const install = speak()
  await until(() => install.started.length === 1)
  install.started[0]!.exit(1, 'npm error code ENOTFOUND\nnpm error network request failed\nnpm error A complete log of this run is in a file')
  await expect(install.done).rejects.toThrow(plain)

  pretendInstalled()
  const model = speak()
  await until(() => model.started.length === 1)
  model.started[0]!.print({ type: 'error', message: 'fetch failed' })
  model.started[0]!.exit(1)
  await expect(model.done).rejects.toThrow(plain)
})
