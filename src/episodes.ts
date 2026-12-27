// An episode as it's kept: with its space, chatStorage(<space id>)/podcast/<id>.json for its record and script, and its
// sound beside it.
import { join } from 'node:path'
import type { ExtensionHost, ExtensionStorage } from '@kothar/extension-api'
import type { Script } from './script.ts'

export type PodcastSource = { kind: 'research' | 'note'; ref?: string }
type Phase = 'waiting' | 'writing' | 'installing' | 'downloading' | 'speaking' | 'saving' | 'ready' | 'failed' | 'stopped'
export const ACTIVE: readonly Phase[] = ['waiting', 'writing', 'installing', 'downloading', 'speaking', 'saving']

export type Episode = {
  id: string
  spaceId: string
  title: string
  source?: PodcastSource
  createdAt: string
  phase: Phase
  // 0 to 1, while downloading or speaking.
  progress?: number
  voice?: 'natural' | 'mac'
  // Why the Mac's voices read it when natural voices are on.
  fallback?: string
  script?: Script
  audio?: string
  mime?: string
  seconds?: number
  error?: string
}

export const DIR = 'podcast'

export const voiceName = (episode: Episode) => (episode.voice === 'mac' ? 'Mac voices' : 'Natural voices')

export const storeOf = (h: ExtensionHost, spaceId: string): ExtensionStorage => h.chatStorage(spaceId)
export const folderOf = (h: ExtensionHost, spaceId: string) => join(storeOf(h, spaceId).dir, DIR)

/** The kept episodes. isLive: whether one is being made now; one saved half-made that isn't was cut off. */
export function episodeStore(isLive: (id: string) => boolean) {
  const read = (h: ExtensionHost, spaceId: string, id: string): Episode | undefined => {
    if (!/^[a-z0-9-]+$/.test(id)) return undefined
    const text = storeOf(h, spaceId).read(`${DIR}/${id}.json`)
    if (!text) return undefined
    const episode = JSON.parse(text) as Episode
    if (ACTIVE.includes(episode.phase) && !isLive(id)) return { ...episode, phase: 'stopped', error: 'Stopped before it finished' }
    return episode
  }
  return {
    read,
    save: (h: ExtensionHost, episode: Episode) => storeOf(h, episode.spaceId).write(`${DIR}/${episode.id}.json`, JSON.stringify(episode, null, 2)),
    list: (h: ExtensionHost, spaceId: string): Episode[] =>
      storeOf(h, spaceId)
        .list(DIR)
        .filter((f) => f.name.endsWith('.json'))
        .map((f) => read(h, spaceId, f.name.slice(0, -5)))
        .filter((e): e is Episode => e !== undefined)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  }
}
