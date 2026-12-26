// Makes the episodes, one at a time: the user's own engine writes the script in one model call (host.complete), a voice
// on this computer reads it (voices.ts), and the sound is saved with the episode. An episode can be stopped at any
// point: it shows as stopped at once, and whatever its run still does saves nothing.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionHost } from '@kothar/extension-api'
import { join as joinPcm, readWav, seconds, writeWav } from './audio.ts'
import { DIR, type Episode, episodeStore, folderOf, storeOf } from './episodes.ts'
import { parseScript, pieces, SCRIPT_SCHEMA, scriptRequest, spoken } from './script.ts'
import { createVoices, encode, VoiceUnavailable, type SpeakJob, type VoiceProgress, type Voices } from './voices.ts'

const RATE = 24_000
// Pauses between turns and between pieces of one long turn, in seconds.
const TURN_PAUSE = 0.35
const PIECE_PAUSE = 0.12
const SCRIPT_TIMEOUT_MS = 5 * 60_000

export type StudioOptions = {
  // The voices (tests give fakes); the real ones by default.
  voices?: (host: ExtensionHost, dir: string) => Voices
  // How the joined WAV is squeezed (tests leave it WAV).
  encode?: (host: ExtensionHost, wav: string, m4a: string, signal: AbortSignal) => Promise<'m4a' | 'wav'>
}

// work, or a rejection as soon as signal aborts: for work that can't be stopped, whose late answer is then dropped.
const unlessStopped = <T>(work: Promise<T>, signal: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error('Stopped'))
    if (signal.aborted) stop()
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })

/** natural: whether the user has natural voices on. refresh: draws a space's cards again. */
export function createStudio(options: StudioOptions, natural: () => boolean, refresh: (h: ExtensionHost, spaceId: string) => void) {
  // The episodes waiting or being made, each with what stops it.
  const live = new Map<string, { episode: Episode; controller: AbortController }>()
  const episodes = episodeStore((id) => live.has(id))
  let queue: Promise<void> = Promise.resolve()
  let voices: Voices | undefined
  let lastDraw = 0

  // Progress draws at most twice a second; a change of phase draws at once.
  const draw = (h: ExtensionHost, spaceId: string, force: boolean) => {
    const now = h.now().getTime()
    if (!force && now - lastDraw < 500) return
    lastDraw = now
    refresh(h, spaceId)
  }

  type Run = { h: ExtensionHost; episode: Episode; signal: AbortSignal }
  const update = ({ h, episode, signal }: Run, change: Partial<Episode>, force = true) => {
    if (signal.aborted) return
    Object.assign(episode, change)
    episodes.save(h, episode)
    draw(h, episode.spaceId, force)
  }

  const writeScript = async (run: Run) => {
    const { h, episode, signal } = run
    update(run, { phase: 'writing', progress: undefined })
    const source = storeOf(h, episode.spaceId).read(`${DIR}/${episode.id}.source.md`) ?? ''
    const reply = await unlessStopped(
      h.complete({
        system: h.prompt('script'),
        prompt: scriptRequest(episode.title, source),
        schema: SCRIPT_SCHEMA,
        timeoutMs: SCRIPT_TIMEOUT_MS,
        chatId: episode.spaceId,
      }),
      signal,
    )
    update(run, { script: parseScript(reply, episode.title) })
  }

  const speak = async (run: Run, jobs: SpeakJob[]) => {
    const { h, episode, signal } = run
    voices ??= (options.voices ?? createVoices)(h, h.storage.dir)
    const report = (p: VoiceProgress) => {
      const phase = p.phase === 'install' ? 'installing' : p.phase === 'download' ? 'downloading' : 'speaking'
      update(run, { phase, progress: p.progress }, phase !== episode.phase)
    }
    const useNatural = natural()
    update(run, { phase: 'speaking', progress: 0, voice: useNatural ? 'natural' : 'mac', fallback: undefined })
    try {
      await (useNatural ? voices.natural : voices.mac).speak(jobs, report, signal)
    } catch (error) {
      if (!useNatural || !(error instanceof VoiceUnavailable)) throw error
      // Natural voices can't be set up here at all: the Mac's read it instead, and the card says why.
      update(run, { phase: 'speaking', progress: 0, voice: 'mac', fallback: error.message })
      await voices.mac.speak(jobs, report, signal)
    }
  }

  // Writes the script, records it and saves the episode.
  const produce = async (run: Run, folder: string, parts: string) => {
    const { h, episode, signal } = run
    if (!episode.script) await writeScript(run)

    // Each turn in pieces a voice reads well; the parts go in a folder of their own until they're joined.
    rmSync(parts, { recursive: true, force: true })
    mkdirSync(parts, { recursive: true })
    const jobs: (SpeakJob & { pause: number })[] = []
    for (const line of episode.script!.lines) {
      const cut = pieces(spoken(line.text))
      cut.forEach((text, i) => jobs.push({ text, host: line.host, out: join(parts, `${jobs.length}.wav`), pause: i === cut.length - 1 ? TURN_PAUSE : PIECE_PAUSE }))
    }
    await speak(run, jobs)
    if (signal.aborted) return

    update(run, { phase: 'saving', progress: undefined })
    const pcm = joinPcm(
      jobs.map((j) => ({ pcm: readWav(readFileSync(j.out)), pauseAfter: j.pause })),
      RATE,
    )
    const wav = join(folder, `${episode.id}.wav`)
    writeFileSync(wav, writeWav(pcm))
    const kind = await (options.encode ?? encode)(h, wav, join(folder, `${episode.id}.m4a`), signal)
    if (signal.aborted) return
    if (kind === 'm4a') rmSync(wav, { force: true })
    update(run, { phase: 'ready', audio: `${episode.id}.${kind}`, mime: kind === 'm4a' ? 'audio/mp4' : 'audio/wav', seconds: seconds(pcm), progress: undefined })
    h.notify({ chatId: episode.spaceId, title: 'Podcast ready', body: episode.title })
  }

  // One episode's turn in the queue. It never rejects, whatever happens, so the next one always gets its own.
  const record = async (run: Run) => {
    const { h, episode, signal } = run
    if (signal.aborted) return
    try {
      const folder = folderOf(h, episode.spaceId)
      const parts = join(folder, `${episode.id}.parts`)
      try {
        await produce(run, folder, parts)
      } catch (error) {
        update(run, { phase: 'failed', error: error instanceof Error ? error.message : String(error) })
      } finally {
        rmSync(parts, { recursive: true, force: true })
        // Stopped while it was saving: Try again makes the sound afresh.
        if (signal.aborted) for (const kind of ['wav', 'm4a']) rmSync(join(folder, `${episode.id}.${kind}`), { force: true })
      }
    } catch {
      // The space went while its episode was being made.
    } finally {
      if (live.get(episode.id)?.controller.signal === signal) live.delete(episode.id)
    }
  }

  // Stops an episode's run and forgets it, so nothing waits on it: a new run of the same episode is its own.
  const end = (id: string) => {
    const running = live.get(id)
    live.delete(id)
    running?.controller.abort()
    return running?.episode
  }

  return {
    ...episodes,
    /** Whether any episode waits or is being made. */
    busy: () => live.size > 0,
    /** Resolves once everything started so far has ended, a stopped voice's process included. */
    settled: () => queue,
    /** Makes the episode, after the ones before it. */
    start(h: ExtensionHost, episode: Episode) {
      if (live.has(episode.id)) return
      const controller = new AbortController()
      live.set(episode.id, { episode, controller })
      const run = { h, episode, signal: controller.signal }
      update(run, { phase: 'waiting', error: undefined, progress: undefined })
      queue = queue.then(() => record(run))
    },
    stop(h: ExtensionHost, id: string) {
      const episode = end(id)
      if (!episode) return
      episodes.save(h, { ...episode, phase: 'stopped', error: undefined, progress: undefined })
      draw(h, episode.spaceId, true)
    },
    stopAll() {
      for (const id of [...live.keys()]) end(id)
    },
    remove(h: ExtensionHost, spaceId: string, id: string) {
      end(id)
      const store = storeOf(h, spaceId)
      for (const f of store.list(DIR)) if (f.name.startsWith(`${id}.`)) store.remove(`${DIR}/${f.name}`)
      rmSync(join(folderOf(h, spaceId), `${id}.parts`), { recursive: true, force: true })
    },
  }
}
