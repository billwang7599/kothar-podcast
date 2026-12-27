// Runs a command that a stop signal ends.
import type { ExtensionHost } from '@kothar/extension-api'

export type CommandOptions = { cwd: string; env?: Record<string, string>; timeoutMs?: number; signal: AbortSignal; onOutput?: (chunk: string) => void }

/**
 * Runs command and resolves once it has exited, as host.run does. When signal aborts, it's stopped by its own handle,
 * and this rejects once it's gone.
 */
export async function runCommand(host: ExtensionHost, command: string, args: string[], options: CommandOptions): Promise<{ code: number | null; stderr: string }> {
  const { cwd, env, timeoutMs, signal, onOutput } = options
  if (signal.aborted) throw new Error('Stopped')
  const child = await host.spawn(command, args, { cwd, ...(env && { env }) })
  return new Promise((resolve, reject) => {
    let timedOut = false
    const timeout =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            child.stop()
          }, timeoutMs)
    const stop = () => child.stop()
    signal.addEventListener('abort', stop, { once: true })
    if (onOutput) child.onOutput(onOutput)
    child.onExit((code, stderr) => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(new Error('Stopped'))
      else resolve(timedOut ? { code: null, stderr: `${command} took too long` } : { code, stderr })
    })
    // Stopped while it was starting.
    if (signal.aborted) child.stop()
  })
}
