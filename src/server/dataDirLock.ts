import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { atomicWriteFile, StateLog } from './sessionState'

/*
  One process at a time per data directory. Two of them would open a second socket for every session in it:
  WhatsApp drops one, and the two overwrite each other's keys.

  A file with a heartbeat rather than an OS lock: Node has none, and the directory can be a network share.
  Whether a holder is alive is judged only by whether its file changes while we watch, never by process ids
  or clocks (both repeat across containers). An orderly stop deletes the file, so a normal restart does not
  wait; after a crash the next start waits `staleMs`.
*/

export const LOCK_FILE = '.connector.lock'

export interface DataDirLockOptions {
  log: StateLog
  /** Another process took the directory over (this one was frozen for longer than `staleMs`). */
  onLost: () => void
  heartbeatMs?: number
  staleMs?: number
  pollMs?: number
  /** Ends the wait; acquire then resolves null. */
  isCancelled?: () => boolean
}

export class DataDirLock {
  private timer: ReturnType<typeof setInterval> | null = null
  private beat = 0
  private busy = false
  private released = false
  private readonly id = randomUUID()

  private constructor(
    private readonly file: string,
    private readonly opts: DataDirLockOptions,
  ) {}

  /** Waits until the directory is free (or its holder is dead) and takes it. */
  static async acquire(dir: string, opts: DataDirLockOptions): Promise<DataDirLock | null> {
    const pollMs = opts.pollMs ?? 2_000
    const staleMs = opts.staleMs ?? 20_000
    const lock = new DataDirLock(path.join(dir, LOCK_FILE), opts)
    let seen: string | undefined
    let unchangedSince = 0
    let told = false

    for (;;) {
      if (opts.isCancelled?.()) return null
      try {
        if (lock.tryCreate()) return lock.hold()
      } catch (err) {
        // A directory that cannot be locked must not take every session offline.
        opts.log.error({ err: (err as Error).message, dir }, '[lock] could not lock the data directory - continuing without the lock')
        return lock
      }

      const content = await fsp.readFile(lock.file, 'utf-8').catch(() => undefined)
      const now = performance.now()
      if (content === undefined || content !== seen) {
        seen = content
        unchangedSince = now
      } else if (now - unchangedSince >= staleMs) {
        opts.log.warn({ dir, holder: describe(content) }, '[lock] the holder of the data directory is gone - taking it over')
        await atomicWriteFile(lock.file, lock.content()).catch(() => undefined)
        // Two waiters can get here together: the last to write wins, the other sees it and waits on.
        await sleep(pollMs)
        if (lock.ownsFile(await fsp.readFile(lock.file, 'utf-8').catch(() => ''))) return lock.hold()
        seen = undefined
        continue
      }

      if (!told && content !== undefined) {
        told = true
        // A warning, not an error: most often the holder was a connector killed without stopping (docker rm -f),
        // and this one takes over after `staleMs`. Only a holder that is really running keeps it waiting.
        opts.log.warn(
          { dir, holder: describe(content), waitSeconds: Math.round(staleMs / 1000) },
          '[lock] the data directory is locked by another connector - waiting: a lock left by a connector that was killed is taken over shortly; while another connector really runs on it, no session is started until it stops',
        )
      }
      await sleep(pollMs)
    }
  }

  /** Gives the directory up. Safe to call twice. */
  release(): void {
    this.released = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    try {
      if (this.ownsFile(fs.readFileSync(this.file, 'utf-8'))) fs.rmSync(this.file, { force: true })
    } catch {
      /* nothing to release */
    }
  }

  private tryCreate(): boolean {
    let fd: number
    try {
      fd = fs.openSync(this.file, 'wx', 0o600)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw err
    }
    try {
      fs.writeFileSync(fd, this.content(), 'utf-8')
    } finally {
      fs.closeSync(fd)
    }
    return true
  }

  private hold(): DataDirLock {
    this.timer = setInterval(() => void this.renew(), this.opts.heartbeatMs ?? 4_000)
    this.timer.unref()
    return this
  }

  private async renew(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      let current: string | undefined
      try {
        current = await fsp.readFile(this.file, 'utf-8')
      } catch (err) {
        // Missing: put back. Unreadable (a storage hiccup): the next beat tries again.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      if (this.released) return
      if (current && !this.ownsFile(current)) {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
        this.opts.log.error({ holder: describe(current) }, '[lock] another connector took the data directory over')
        this.opts.onLost()
        return
      }
      this.beat++
      await atomicWriteFile(this.file, this.content())
      // Released while that was being written: the file just came back.
      if (this.released) this.release()
    } catch (err) {
      this.opts.log.warn({ err: (err as Error).message }, '[lock] heartbeat failed')
    } finally {
      this.busy = false
    }
  }

  private content(): string {
    return JSON.stringify({ id: this.id, beat: this.beat, host: os.hostname(), pid: process.pid })
  }

  private ownsFile(content: string): boolean {
    try {
      return (JSON.parse(content) as { id?: string }).id === this.id
    } catch {
      return false
    }
  }
}

function describe(content: string | undefined): string {
  try {
    const { host, pid } = JSON.parse(content ?? '') as { host?: string; pid?: number }
    return `${host}:${pid}`
  } catch {
    return 'unknown'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
