// The player's dock: the episode picked in each space, with its transcript and the space's other episodes.
//
// A view carries its page's sound inside it (an html view can load nothing), millions of characters for one episode,
// and every refresh of the space draws open panels again: up to twice a second while another episode records.
// So a refresh Podcast makes itself leaves an open player as it is, unless what it shows has changed.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionHost, ExtensionPanel, ExtensionView } from '@kothar/extension-api'
import { type Episode, type episodeStore, folderOf, voiceName } from './episodes.ts'
import { length, playerPage } from './player.ts'
import { transcript } from './script.ts'

const PLAYER = 'player'

export function createPlayerPanel(episodes: Pick<ReturnType<typeof episodeStore>, 'read' | 'list'>, spaceOf: (h: ExtensionHost, chatId: string) => string) {
  // The episode each space's player shows.
  const playing = new Map<string, string>()
  // What each chat's player was last drawn with.
  const drawn = new Map<string, string>()
  let refreshing = false

  const playingIn = (h: ExtensionHost, spaceId: string): Episode | undefined => {
    const id = playing.get(spaceId)
    return id ? episodes.read(h, spaceId, id) : undefined
  }
  const readyIn = (h: ExtensionHost, spaceId: string) => episodes.list(h, spaceId).filter((e) => e.phase === 'ready')

  const playerView = (h: ExtensionHost, spaceId: string): ExtensionView => {
    const episode = playingIn(h, spaceId)
    if (!episode || episode.phase !== 'ready' || !episode.audio) {
      const ready = readyIn(h, spaceId)
      if (!ready.length) return { type: 'empty', title: 'No episodes yet', text: 'Open a research report and pick Make podcast.' }
      return {
        type: 'list',
        label: 'Episodes',
        items: ready.map((e) => ({ key: e.id, label: e.title, detail: length(e.seconds ?? 0), action: { name: 'open', value: e.id } })),
      }
    }
    const file = join(folderOf(h, spaceId), episode.audio)
    if (!existsSync(file)) return { type: 'empty', text: 'This episode’s sound file is missing.' }
    const base64 = readFileSync(file).toString('base64')
    const others = readyIn(h, spaceId).filter((e) => e.id !== episode.id)
    return {
      type: 'stack',
      gap: 'relaxed',
      children: [
        { type: 'stack', gap: 'tight', children: [{ type: 'heading', text: episode.title }, { type: 'text', text: `${length(episode.seconds ?? 0)} · ${voiceName(episode)}`, tone: 'muted', small: true }] },
        { type: 'html', html: playerPage({ mime: episode.mime ?? 'audio/mp4', base64, title: episode.title, seconds: episode.seconds ?? 0 }), label: `Player for ${episode.title}`, height: 64, theme: true },
        ...(episode.script ? [{ type: 'section' as const, title: 'Transcript', open: true, children: [{ type: 'markdown' as const, text: transcript(episode.script) }] }] : []),
        ...(others.length
          ? [
              {
                type: 'section' as const,
                title: 'Other episodes',
                open: false,
                children: [{ type: 'list' as const, label: 'Other episodes', items: others.map((e) => ({ key: e.id, label: e.title, detail: length(e.seconds ?? 0), action: { name: 'open', value: e.id } })) }],
              },
            ]
          : []),
      ],
    }
  }

  // Everything playerView draws, but for the sound and script, which never change once an episode is ready.
  const contentOf = (h: ExtensionHost, spaceId: string) =>
    JSON.stringify([playingIn(h, spaceId)?.id, readyIn(h, spaceId).map((e) => [e.id, e.title, e.audio, e.seconds])])

  const panel: ExtensionPanel = {
    id: PLAYER,
    title: 'Podcast',
    icon: 'headphones',
    placement: 'dock',
    // Opened from an episode's card, not a tab of its own.
    tab: false,
    render(chat, { host }) {
      const spaceId = spaceOf(host, chat.id)
      const content = contentOf(host, spaceId)
      // A drawing that never comes leaves the last one on screen.
      if (refreshing && drawn.get(chat.id) === content) return new Promise<never>(() => {})
      drawn.set(chat.id, content)
      return playerView(host, spaceId)
    },
    onAction(action, chat, { host }) {
      if (action.name === 'open' && typeof action.value === 'string') playing.set(spaceOf(host, chat.id), action.value)
    },
  }

  return {
    panel,
    /** Draws the chat's cards again, and its player if what it shows has changed. */
    refresh(h: ExtensionHost, chatId: string) {
      refreshing = true
      try {
        h.refresh(chatId)
      } finally {
        refreshing = false
      }
    },
    play(h: ExtensionHost, chatId: string, id: string) {
      playing.set(spaceOf(h, chatId), id)
      h.showPanel(chatId, PLAYER)
      h.refresh(chatId)
    },
    chatRemoved(chatId: string) {
      playing.delete(chatId)
      drawn.delete(chatId)
    },
  }
}
