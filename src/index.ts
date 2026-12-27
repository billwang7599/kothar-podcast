// Podcast: turns something long to read, such as a research report, into a short episode two hosts talk through,
// recorded on this computer and played inside Kothar.
//
// Another extension hands it a source through the 'podcast' capability (PodcastApi.make): Research does, with a Make
// podcast button on each report. studio.ts makes the episode, and episodes.ts keeps it with its space. A card in the
// space's chat shows its progress, then opens the player beside the chat; a notification says when it's ready.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Extension, ExtensionContext, ExtensionHost, ExtensionView } from '@kothar/extension-api'
import { ACTIVE, DIR, type Episode, folderOf, type PodcastSource, storeOf, voiceName } from './episodes.ts'
import { length } from './player.ts'
import { createPlayerPanel } from './player-panel.ts'
import { SCRIPT_PROMPT } from './script.ts'
import { createStudio, type StudioOptions } from './studio.ts'
import { clearLeftScripts } from './voices.ts'

export type { Episode, PodcastSource } from './episodes.ts'
export type PodcastRequest = { chatId: string; title: string; text: string; source?: PodcastSource }
// What the extension shares under the 'podcast' capability: start an episode of text in chatId's space. It returns at
// once; the card in the space's chat follows it.
export type PodcastApi = { make(request: PodcastRequest): { id: string } }

const CARD = 'episode'

const HEADPHONES = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11"/><rect x="2.5" y="9.5" width="3" height="4.5" rx="1"/><rect x="10.5" y="9.5" width="3" height="4.5" rx="1"/></svg>`

export function createPodcastExtension(options: StudioOptions = {}): Extension {
  // The extension's settings as last given to a hook: the capability's make has no context of its own to read them from.
  let natural = true
  const remember = (context: ExtensionContext) => (natural = context.values.naturalVoices !== false)
  const spaceOf = (h: ExtensionHost, chatId: string) => h.space(chatId)?.id ?? chatId
  const studio = createStudio(options, () => natural, (h, spaceId) => player.refresh(h, spaceId))
  const player = createPlayerPanel(studio, spaceOf)

  const make = (context: ExtensionContext, request: PodcastRequest): { id: string } => {
    const h = context.host
    if (!request.text.trim()) throw new Error('There’s nothing to make a podcast of')
    const spaceId = spaceOf(h, request.chatId)
    if (!h.chat(spaceId)) throw new Error('That space is gone')
    const id = `${h.now().getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const title = request.title.trim().slice(0, 120) || 'Podcast'
    const episode: Episode = { id, spaceId, title, ...(request.source && { source: request.source }), createdAt: h.now().toISOString(), phase: 'waiting' }
    mkdirSync(folderOf(h, spaceId), { recursive: true })
    storeOf(h, spaceId).write(`${DIR}/${id}.source.md`, request.text)
    studio.save(h, episode)
    h.note(spaceId, `Podcast: ${title}`, { view: { id: CARD, key: id } })
    studio.start(h, episode)
    return { id }
  }

  // What the card says while an episode is being made.
  const statusOf = (episode: Episode): string => {
    const pct = episode.progress === undefined ? '' : ` ${Math.round(episode.progress * 100)}%`
    switch (episode.phase) {
      case 'waiting':
        return 'Waiting for the episode before it'
      case 'writing':
        return 'Writing the script…'
      case 'installing':
        return 'Setting up the voices, the first time only…'
      case 'downloading':
        return `Downloading the voices, the first time only…${pct}`
      case 'speaking':
        return `Recording…${pct}`
      case 'saving':
        return 'Saving…'
      default:
        return ''
    }
  }

  const cardView = (episode: Episode): ExtensionView => {
    const title: ExtensionView = { type: 'text', text: episode.title }
    if (ACTIVE.includes(episode.phase)) {
      return {
        type: 'row',
        justify: 'between',
        children: [
          { type: 'stack', gap: 'tight', children: [title, { type: 'text', text: statusOf(episode), tone: 'muted', small: true }] },
          { type: 'button', label: 'Stop', variant: 'ghost', action: { name: 'stop' } },
        ],
      }
    }
    const remove: ExtensionView = {
      type: 'menu',
      label: `More for ${episode.title}`,
      items: [{ label: 'Delete', action: { name: 'delete' }, danger: true, confirm: { text: 'Delete this episode?', body: 'Its sound and script are deleted.', ok: 'Delete', danger: true } }],
    }
    if (episode.phase === 'ready') {
      const detail = [`${length(episode.seconds ?? 0)}`, voiceName(episode), ...(episode.fallback ? [episode.fallback] : [])].join(' · ')
      return {
        type: 'row',
        justify: 'between',
        children: [
          { type: 'stack', gap: 'tight', children: [title, { type: 'text', text: detail, tone: 'muted', small: true }] },
          { type: 'row', justify: 'end', children: [{ type: 'button', label: 'Play', variant: 'primary', action: { name: 'play' } }, remove] },
        ],
      }
    }
    const why = episode.phase === 'stopped' ? (episode.error ?? 'Stopped') : `Didn’t finish: ${episode.error ?? 'something went wrong'}`
    return {
      type: 'row',
      justify: 'between',
      children: [
        { type: 'stack', gap: 'tight', children: [title, { type: 'text', text: why, tone: episode.phase === 'failed' ? 'error' : 'muted', small: true }] },
        { type: 'row', justify: 'end', children: [{ type: 'button', label: 'Try again', action: { name: 'again' } }, remove] },
      ],
    }
  }

  // Disk the natural voices take (code and model), for Settings.
  const sizeOf = (path: string): number => {
    let total = 0
    const walk = (p: string) => {
      for (const name of readdirSync(p)) {
        const full = join(p, name)
        const s = statSync(full, { throwIfNoEntry: false })
        if (!s) continue
        if (s.isDirectory()) walk(full)
        else total += s.size
      }
    }
    if (existsSync(path)) walk(path)
    return total
  }

  const extension: Extension = {
    id: 'podcast',
    name: 'Podcast',
    summary: 'Listen to a research report as a short podcast',
    docs: 'https://kothar.sh/docs/extensions/podcast/',
    description:
      'Turns a research report into a short podcast of two hosts talking it through, made on this computer: your own engine writes the script and a voice on your Mac reads it. Make one with Make podcast on a report; it plays beside the chat, with its transcript.',
    enabledByDefault: false,
    icons: { headphones: HEADPHONES },
    provides: ['podcast'],
    settings: [
      {
        key: 'naturalVoices',
        type: 'boolean',
        label: 'Natural voices',
        default: true,
        description: 'Kokoro, a free voice model that runs on your Mac: about 330 MB, downloaded the first time. Off, the Mac’s own voices read it, with no download.',
        hint: 'Natural voices need Node.js’s npm to install. Without it, the Mac’s voices read it instead.',
      },
    ],
    prompts: [{ id: 'script', label: 'How episodes are written', text: SCRIPT_PROMPT, where: 'background' }],
    settingsView: {
      render(context) {
        const size = sizeOf(join(context.host.storage.dir, 'kokoro'))
        if (!size) return { type: 'text', text: 'Natural voices aren’t downloaded yet.', tone: 'muted', small: true }
        return {
          type: 'row',
          justify: 'between',
          children: [
            { type: 'text', text: `Natural voices take ${Math.round(size / 1_000_000)} MB on this Mac.`, tone: 'muted', small: true },
            {
              type: 'button',
              label: 'Delete',
              variant: 'ghost',
              action: { name: 'delete-voices' },
              confirm: { text: 'Delete the natural voices?', body: 'They download again the next time an episode needs them.', ok: 'Delete', danger: true },
            },
          ],
        }
      },
      async onAction(action, context) {
        if (action.name !== 'delete-voices') return
        if (studio.busy()) throw new Error('Wait for the episode being made to finish, or stop it')
        // A stopped episode's voice may still be closing, and writing here.
        await studio.settled()
        if (studio.busy()) throw new Error('Wait for the episode being made to finish, or stop it')
        rmSync(join(context.host.storage.dir, 'kokoro'), { recursive: true, force: true })
        context.host.refresh()
      },
    },
    onSettingsChanged(_change, context) {
      remember(context)
    },
    onStart(context) {
      remember(context)
      clearLeftScripts(context.host.storage.dir)
      context.host.provide('podcast', { make: (request: PodcastRequest) => make(context, request) } satisfies PodcastApi)
    },
    onStop: () => studio.stopAll(),
    onChatRemoved: (chat) => player.chatRemoved(chat.id),
    noteViews: [
      {
        id: CARD,
        render(key, chat, context) {
          const episode = studio.read(context.host, spaceOf(context.host, chat.id), key)
          if (!episode) return { type: 'text', text: 'This episode was deleted.', tone: 'muted', small: true }
          return cardView(episode)
        },
        onAction(action, key, chat, context) {
          remember(context)
          const h = context.host
          const spaceId = spaceOf(h, chat.id)
          const episode = studio.read(h, spaceId, key)
          if (!episode) return
          switch (action.name) {
            case 'play':
              return player.play(h, chat.id, key)
            case 'stop':
              return studio.stop(h, key)
            case 'again':
              return studio.start(h, episode)
            case 'delete':
              return studio.remove(h, spaceId, key)
          }
        },
      },
    ],
    panels: [player.panel],
  }
  return extension
}

export default createPodcastExtension()
