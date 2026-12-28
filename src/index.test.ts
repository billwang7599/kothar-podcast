import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Extension, ExtensionHost, ExtensionView } from '@kothar/extension-api'
import { createFakeAdapter } from '@kothar/core/fake'
import { startCore } from '@kothar/core/main'
import { SUMMARY_MODELS, type ClientMessage, type CoreMessage } from '@kothar/core/shared'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { until } from '@kothar/core/test-wait'
import home from './test-home.ts'
import { button, listed, nodeOf, nodes, texts } from './test-views.ts'
import { writeWav } from './audio.ts'
import { createPodcastExtension, type Episode, type PodcastApi } from './index.ts'
import { HOSTS } from './script.ts'
import { VoiceUnavailable, type Voice, type Voices } from './voices.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

const SCRIPT = {
  title: 'Heat pumps, explained',
  lines: [
    { host: 'A', text: 'Today: are heat pumps worth it?' },
    { host: 'B', text: 'Short answer?' },
    { host: 'A', text: 'In most **mild** climates, yes. See [the study](https://example.com).' },
  ],
}

// A voice that writes a quiet WAV per line, a little longer for a longer line, without any model. hold: it waits until
// stopped. unavailable: it can't be set up here.
function fakeVoice(id: Voice['id'], said: string[], options: { hold?: boolean; unavailable?: boolean } = {}): Voice {
  return {
    id,
    async speak(jobs, report, signal) {
      if (options.unavailable) throw new VoiceUnavailable('Natural voices need npm (part of Node.js), which isn’t installed')
      for (const [i, job] of jobs.entries()) {
        if (options.hold) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        if (signal.aborted) throw new Error('Stopped')
        said.push(`${id}:${job.host}:${job.text}`)
        writeFileSync(job.out, writeWav({ rate: 24_000, samples: new Int16Array(job.text.length * 240) }))
        report({ phase: 'speaking', progress: (i + 1) / jobs.length })
      }
    },
  }
}

async function start(options: { reply?: string; write?: () => Promise<string>; natural?: { hold?: boolean; unavailable?: boolean }; naturalVoices?: boolean } = {}) {
  const garage = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-podcast-')))
  const env = { KOTHAR_ENGINE: 'fake', KOTHAR_GARAGE: garage, KOTHAR_WORK: join(garage, 'work'), KOTHAR_PORT: '0' }
  const said: string[] = []
  const prompts: string[] = []
  const voices: Voices = { natural: fakeVoice('natural', said, options.natural), mac: fakeVoice('mac', said) }
  let host: ExtensionHost | undefined
  const podcast = createPodcastExtension({ voices: () => voices, encode: async () => 'wav' })
  // Another extension that makes podcasts through the 'podcast' capability, as Research does with a report.
  let readerHost: ExtensionHost | undefined
  const reader: Extension = {
    id: 'reader',
    name: 'Reader',
    description: 'Makes podcasts of what it reads.',
    enabledByDefault: true,
    optionalDependencies: ['podcast'],
    onStart: ({ host }) => void (readerHost = host),
  }
  const onStart = podcast.onStart!
  podcast.onStart = (context) => {
    host = context.host
    return onStart(context)
  }
  const fake = createFakeAdapter([], 0)
  const adapter = {
    ...fake,
    // With a model Kothar picks for summaries (SUMMARY_MODELS), so host.complete runs.
    detect: async (machine: Parameters<typeof fake.detect>[0]) => {
      const found = await fake.detect(machine)
      return { ...found, models: [...(found.models ?? []), SUMMARY_MODELS[0]!] }
    },
    async complete(_machine: unknown, request: { prompt: string }) {
      prompts.push(request.prompt)
      if (options.write) return options.write()
      return options.reply ?? '```json\n' + JSON.stringify(SCRIPT) + '\n```'
    },
  } as typeof fake
  const kothar = await startCore({ env, adapters: [adapter], extensions: [podcast, reader, home], machine: sandboxingMachine })
  cleanups.push(async () => {
    await kothar.close(true)
    rmSync(garage, { recursive: true, force: true })
  })
  const messages: CoreMessage[] = []
  kothar.core.onMessage((m) => messages.push(m))
  const handle = (m: ClientMessage) => kothar.core.handle(m, (r) => messages.push(r)) as unknown as Promise<void> | undefined
  handle({ type: 'engine.setEnabled', engine: 'fake', enabled: true })
  handle({ type: 'workFolder.set', path: join(garage, 'work') })
  handle({ type: 'extension.setEnabled', extensionId: 'podcast', enabled: true })
  if (options.naturalVoices === false) handle({ type: 'extension.setValue', extensionId: 'podcast', key: 'naturalVoices', value: false })
  await until(() => host !== undefined && kothar.core.chats().some((c) => c.extension === 'home'))
  handle({ type: 'chat.create', name: 'Energy' })
  const space = kothar.core.chats().findLast((c) => c.name === 'Energy')!.id

  const api = () => host!.use<PodcastApi>('podcast')!
  const episode = (id: string) => JSON.parse(readFileSync(join(host!.chatStorage(space).dir, 'podcast', `${id}.json`), 'utf8')) as Episode
  const save = (id: string, change: Partial<Episode>) =>
    writeFileSync(join(host!.chatStorage(space).dir, 'podcast', `${id}.json`), JSON.stringify({ ...episode(id), ...change }))
  // The Delete button on Podcast's page in Settings.
  const deleteVoices = () => podcast.settingsView!.onAction!({ name: 'delete-voices' }, { host: host!, values: {} })
  const drawn = <T extends CoreMessage['type']>(type: T) => messages.filter((m): m is Extract<CoreMessage, { type: T }> => m.type === type)
  const card = async (key: string, action?: { name: string; value?: unknown }): Promise<ExtensionView> => {
    const where = { chatId: space, extension: 'podcast', noteView: 'episode', key }
    if (action) await handle({ type: 'extension.noteView.action', ...where, action } as ClientMessage)
    const seen = drawn('extension.noteView').length
    await handle({ type: 'extension.noteView.get', ...where })
    await until(() => drawn('extension.noteView').length > seen)
    const shown = drawn('extension.noteView').at(-1)!
    if (!shown.view) throw new Error(shown.error ?? 'no view')
    return shown.view
  }
  const panel = async (extension: string, name: string, action?: { name: string; value?: unknown }): Promise<ExtensionView> => {
    const where = { chatId: space, extension, panel: name }
    if (action) await handle({ type: 'extension.panel.action', ...where, action } as ClientMessage)
    const seen = drawn('extension.panel').length
    await handle({ type: 'extension.panel.get', ...where })
    await until(() => drawn('extension.panel').length > seen)
    const shown = drawn('extension.panel').at(-1)!
    if (!shown.view) throw new Error(shown.error ?? 'no view')
    return shown.view
  }
  const log = () => host!.read(space)
  return { garage, space, reader: () => readerHost!, said, prompts, api, episode, save, deleteVoices, card, panel, drawn, handle, log, host: () => host!, kothar }
}

const REPORT = '# Heat pumps\n\nIn mild climates they cut heating bills by about half.'

it('makes an episode from text: a card in the space, the script on the user’s engine, a voice per host, then ready', async () => {
  const t = await start()
  const { id } = t.api().make({ chatId: t.space, title: 'Are heat pumps worth it?', text: REPORT, source: { kind: 'research', ref: 'r1' } })
  expect(t.log().some((e) => e.type === 'extension.note' && e.view?.id === 'episode' && e.view.key === id)).toBe(true)
  await until(() => t.episode(id).phase === 'ready')

  const done = t.episode(id)
  expect(done).toMatchObject({ title: 'Are heat pumps worth it?', voice: 'natural', mime: 'audio/wav', audio: `${id}.wav` })
  expect(done.script?.lines).toHaveLength(3)
  expect(done.seconds).toBeGreaterThan(0)
  // The report went to the model; Markdown and links never reach the voice.
  expect(t.prompts.at(-1)).toContain('cut heating bills')
  expect(t.said).toContain('natural:A:In most mild climates, yes. See the study.')
  expect(t.said.some((s) => s.startsWith('natural:B:'))).toBe(true)
  // The sound sits in the space's own folder; the parts are cleaned away.
  const folder = join(t.host().chatStorage(t.space).dir, 'podcast')
  expect(existsSync(join(folder, `${id}.wav`))).toBe(true)
  expect(existsSync(join(folder, `${id}.parts`))).toBe(false)
  expect(t.drawn('notify').some((n) => n.title === 'Podcast ready' && n.chatId === t.space)).toBe(true)

  const card = await t.card(id)
  expect(texts(card)).toContain('Are heat pumps worth it?')
  expect(button(card, 'Play')).toBeDefined()
})

it('plays in the dock beside the chat: the sound, the player’s controls, and the transcript with both hosts', async () => {
  const t = await start()
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'ready')
  await t.card(id, { name: 'play' })
  expect(t.drawn('extension.panel.show').some((m) => m.panel === 'player' && m.placement === 'dock')).toBe(true)

  const dock = await t.panel('podcast', 'player')
  const page = nodeOf(dock, 'html')!
  expect(page.theme).toBe(true)
  expect(page.html).toContain('data:audio/wav;base64,')
  for (const control of ['id="play"', 'id="seek"', 'id="speed"']) expect(page.html).toContain(control)
  const transcript = nodes(dock).find((n): n is Extract<ExtensionView, { type: 'markdown' }> => n.type === 'markdown')!
  expect(transcript.text).toContain(`**${HOSTS.A}:** Today: are heat pumps worth it?`)
  expect(transcript.text).toContain(`**${HOSTS.B}:** Short answer?`)
})

it('sends an open player its sound again only when what it shows changes, not as another episode is made', async () => {
  const t = await start()
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'ready')
  await t.card(id, { name: 'play' })
  await t.panel('podcast', 'player')
  const sent = () => t.drawn('extension.panel').filter((m) => m.panel === 'player')
  const cards = () => t.drawn('extension.noteView').length
  const [players, cardsBefore] = [sent().length, cards()]

  const other = t.api().make({ chatId: t.space, title: 'Solar', text: REPORT }).id
  await until(() => t.episode(other).phase === 'ready' && sent().length > players)
  // The cards were drawn again as it went; the player only once, with the new episode in its list.
  expect(cards() - cardsBefore).toBeGreaterThan(1)
  expect(sent()).toHaveLength(players + 1)
  expect(JSON.stringify(sent().at(-1)!.view)).toContain('Solar')

  // Opened again, it's drawn whole.
  expect(nodeOf(await t.panel('podcast', 'player'), 'html')!.html).toContain('data:audio/wav;base64,')
  await t.card(id, { name: 'delete' })
  await until(() => nodeOf(sent().at(-1)!.view!, 'html') === undefined)
})

it('offers to make an episode again when its sound file is gone, keeping the others in reach', async () => {
  const t = await start()
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  const other = t.api().make({ chatId: t.space, title: 'Solar', text: REPORT }).id
  await until(() => t.episode(id).phase === 'ready' && t.episode(other).phase === 'ready')
  const sound = join(t.host().chatStorage(t.space).dir, 'podcast', `${id}.wav`)
  rmSync(sound)
  await t.card(id, { name: 'play' })
  const gone = await t.panel('podcast', 'player')
  expect(texts(gone)).toEqual(['Heat pumps', 'This episode’s sound file is missing.'])
  expect(listed(gone)).toEqual(['Solar'])

  // Made again from the script it has, with no second model call; the open panel plays it once it's ready.
  const calls = t.prompts.length
  await t.panel('podcast', 'player', button(gone, 'Make it again')!.action)
  const last = () => t.drawn('extension.panel').filter((m) => m.panel === 'player').at(-1)!.view!
  await until(() => t.episode(id).phase === 'ready' && existsSync(sound) && nodeOf(last(), 'html') !== undefined)
  expect(t.prompts).toHaveLength(calls)

  rmSync(sound)
  expect(nodeOf(await t.panel('podcast', 'player', { name: 'open', value: other }), 'html')).toBeDefined()
})

it('says so in the player when making an episode again is stopped, and offers it once more', async () => {
  const hold = { hold: false }
  const t = await start({ natural: hold })
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'ready')
  rmSync(join(t.host().chatStorage(t.space).dir, 'podcast', `${id}.wav`))
  await t.card(id, { name: 'play' })
  hold.hold = true
  const making = await t.panel('podcast', 'player', { name: 'again', value: id })
  expect(texts(making)).toEqual(['Heat pumps', 'Being made again. It plays here once it’s ready.'])
  expect(button(making, 'Make it again')).toBeUndefined()
  await t.card(id, { name: 'stop' })
  const stopped = await t.panel('podcast', 'player')
  expect(texts(stopped)).toEqual(['Heat pumps', 'Stopped'])
  expect(button(stopped, 'Make it again')).toBeDefined()
})

it('reads with the Mac’s voices when natural voices can’t be set up, and says why on the card', async () => {
  const t = await start({ natural: { unavailable: true } })
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'ready')
  expect(t.episode(id)).toMatchObject({ voice: 'mac', fallback: expect.stringContaining('npm') })
  expect(t.said.every((s) => s.startsWith('mac:'))).toBe(true)
  expect(texts(await t.card(id)).join(' ')).toContain('Mac voices')
})

it('uses the Mac’s voices with no download when Natural voices is off', async () => {
  const t = await start({ naturalVoices: false })
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'ready')
  expect(t.episode(id).voice).toBe('mac')
  expect(t.episode(id).fallback).toBeUndefined()
})

it('stops when asked, then Try again records it from the script it already has', async () => {
  const t = await start({ natural: { hold: true } })
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'speaking')
  const running = await t.card(id)
  expect(texts(running).join(' ')).toContain('Recording')
  await t.card(id, { name: 'stop' })
  await until(() => t.episode(id).phase === 'stopped')
  expect(button(await t.card(id), 'Try again')).toBeDefined()
  expect(t.prompts).toHaveLength(1)
})

it('stops a waiting episode at once: it offers Try again, and Delete voices works, once nothing else is being made', async () => {
  const t = await start({ natural: { hold: true } })
  const first = t.api().make({ chatId: t.space, title: 'First', text: REPORT }).id
  const second = t.api().make({ chatId: t.space, title: 'Second', text: REPORT }).id
  await until(() => t.episode(first).phase === 'speaking')
  expect(texts(await t.card(second)).join(' ')).toContain('Waiting for the episode before it')
  const stopped = await t.card(second, { name: 'stop' })
  expect(texts(stopped)).toContain('Stopped')
  expect(button(stopped, 'Try again')).toBeDefined()
  expect(t.episode(second).phase).toBe('stopped')
  await expect(t.deleteVoices()).rejects.toThrow('Wait for the episode being made')

  await t.card(first, { name: 'stop' })
  await t.deleteVoices()
  // Tried again, it's made as any other.
  await t.card(second, { name: 'again' })
  await until(() => t.episode(second).phase === 'speaking')
})

it('stops at once while the script is written, lets the next episode go on, and drops the late answer', async () => {
  const answers: ((reply: string) => void)[] = []
  const t = await start({ write: () => new Promise((resolve) => answers.push(resolve)) })
  const first = t.api().make({ chatId: t.space, title: 'First', text: REPORT }).id
  const second = t.api().make({ chatId: t.space, title: 'Second', text: REPORT }).id
  await until(() => answers.length === 1)
  const stopped = await t.card(first, { name: 'stop' })
  expect(texts(stopped)).toContain('Stopped')
  expect(button(stopped, 'Try again')).toBeDefined()
  // The next one starts while the first's answer is still out.
  await until(() => answers.length === 2)
  answers[0]!(JSON.stringify(SCRIPT))
  answers[1]!(JSON.stringify(SCRIPT))
  await until(() => t.episode(second).phase === 'ready')
  expect(t.episode(first)).toMatchObject({ phase: 'stopped' })
  expect(t.episode(first).script).toBeUndefined()

  // Tried again, it asks for a script of its own.
  await t.card(first, { name: 'again' })
  await until(() => answers.length === 3)
  answers[2]!(JSON.stringify(SCRIPT))
  await until(() => t.episode(first).phase === 'ready')
})

it('keeps making episodes after the space of one being made is deleted', async () => {
  const answers: ((reply: string) => void)[] = []
  const t = await start({ write: () => new Promise((resolve) => answers.push(resolve)) })
  t.handle({ type: 'chat.create', name: 'Short-lived' })
  const gone = t.kothar.core.chats().findLast((c) => c.name === 'Short-lived')!.id
  t.api().make({ chatId: gone, title: 'First', text: REPORT })
  await until(() => answers.length === 1)
  t.handle({ type: 'chat.delete', chatId: gone })
  await until(() => !t.kothar.core.chats().some((c) => c.id === gone))
  answers[0]!(JSON.stringify(SCRIPT))
  const { id } = t.api().make({ chatId: t.space, title: 'Second', text: REPORT })
  await until(() => answers.length === 2)
  answers[1]!(JSON.stringify(SCRIPT))
  await until(() => t.episode(id).phase === 'ready')
})

it('puts right an episode an older version left waiting for good', async () => {
  const t = await start()
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'ready')
  t.save(id, { phase: 'waiting', audio: undefined })
  const card = await t.card(id)
  expect(texts(card)).toContain('Stopped before it finished')
  await t.card(id, { name: 'again' })
  await until(() => t.episode(id).phase === 'ready' && t.episode(id).audio !== undefined)
})

it('says why when the model writes no usable script', async () => {
  const t = await start({ reply: 'Sorry, I can’t help with that.' })
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'failed')
  const card = await t.card(id)
  expect(texts(card).join(' ')).toContain('didn’t write a script')
  expect(button(card, 'Try again')).toBeDefined()
})

it('deletes an episode: its sound, script and record', async () => {
  const t = await start()
  const { id } = t.api().make({ chatId: t.space, title: 'Heat pumps', text: REPORT })
  await until(() => t.episode(id).phase === 'ready')
  await t.card(id, { name: 'delete' })
  const folder = join(t.host().chatStorage(t.space).dir, 'podcast')
  expect(existsSync(join(folder, `${id}.json`))).toBe(false)
  expect(existsSync(join(folder, `${id}.wav`))).toBe(false)
  expect(texts(await t.card(id))).toContain('This episode was deleted.')
})

it('refuses an empty source', async () => {
  const t = await start()
  expect(() => t.api().make({ chatId: t.space, title: 'Nothing', text: '  ' })).toThrow('nothing to make a podcast of')
})

it('makes an episode for another extension through the podcast capability, as Research does, and only while on', async () => {
  const t = await start()
  const maker = t.reader().use<PodcastApi>('podcast')!
  const { id } = maker.make({ chatId: t.space, title: 'Are heat pumps worth it?', text: '# Heat pumps\n\nThe answer.', source: { kind: 'research', ref: 'heat' } })
  await until(() => t.episode(id).phase === 'ready')
  expect(t.episode(id)).toMatchObject({ title: 'Are heat pumps worth it?', source: { kind: 'research', ref: 'heat' } })
  expect(t.prompts.at(-1)).toContain('The answer.')

  t.handle({ type: 'extension.setEnabled', extensionId: 'podcast', enabled: false })
  await until(() => !t.host().extensionEnabled('podcast'))
  expect(t.reader().use('podcast')).toBeUndefined()
})
