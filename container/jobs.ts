import { createReadStream } from 'node:fs'
import type { ReadStream } from 'node:fs'
import type { JobStatus, MediaTicket } from '../shared/extraction.ts'
import type { VideoPlatform } from '../shared/types/media.ts'
import { download, ExtractionFailure } from './extractor.ts'
import type { ExtractorRuntime } from './extractor.ts'

// A download job prepares the file in the background, so the visitor's request does not wait minutes for its first
// byte. The page polls the job's status, which also shows progress, and then fetches the finished file.
//
// A job holds one of the container's download slots from start until its file is removed, because the tracks and
// the merged file take disk space the whole time.

/**
 * How many jobs may prepare or hold a finished file at once. A job holds up to about twice the file limit while the
 * tracks and the merged file coexist, so four jobs need about 12 GiB of the VPS disk.
 */
export const maxJobs = 4
/** How long yt-dlp may take to fetch and merge one file. A 1.5 GiB file needs about 5 Mbps from the platform. */
const prepareTimeout = 40 * 60_000
/** A preparing job stops when the page has not asked about it for this long, for example after the tab closed. */
const abandonAfter = 45_000
/** A finished file that nobody fetched is removed this long after it became ready. */
const keepUnclaimedFor = 2 * 60_000
/** A fetched file is kept this long after its last transfer ended, so a download manager can fetch it again. */
const keepFetchedFor = 30_000
/** A failed job's status stays readable for this long. It holds no slot. */
const keepFailureFor = 2 * 60_000


interface Job {
  status: JobStatus
  controller: AbortController
  path?: string
  cleanup?: () => Promise<void>
  /** Transfers of the finished file that are still open. The file is kept while any is open. */
  readers: number
  lastSeenAt: number
  expiresAt: number
}

const jobs = new Map<string, Job>()

function holdsSlot(job: Job) {
  return job.status.state !== 'failed'
}

function release(id: string, job: Job) {
  job.controller.abort()
  jobs.delete(id)
  void job.cleanup?.().catch(() => {})
}

/** Stops abandoned jobs and removes expired files. Runs on a timer and before each new job. */
export function sweepJobs(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (job.status.state === 'preparing' && now - job.lastSeenAt > abandonAfter) {
      console.error(`job abandoned downloaded=${job.status.downloadedBytes}`)
      release(id, job)
    } else if (job.status.state !== 'preparing' && job.readers === 0 && job.expiresAt <= now) {
      release(id, job)
    }
  }
}

export function activeJobs() {
  let count = 0
  for (const job of jobs.values()) if (holdsSlot(job)) count += 1
  return count
}

/** Starts preparing a file. The caller checks `jobStatus` and the free slots first. */
export function startJob(id: string, ticket: MediaTicket, platform: VideoPlatform, runtime: ExtractorRuntime): JobStatus {
  const started = performance.now()
  const controller = new AbortController()
  const job: Job = {
    status: { state: 'preparing', downloadedBytes: 0, totalBytes: ticket.sizeBytes },
    controller, readers: 0, lastSeenAt: Date.now(), expiresAt: Number.POSITIVE_INFINITY
  }
  jobs.set(id, job)
  const onProgress = (downloadedBytes: number) => {
    if (job.status.state === 'preparing') job.status.downloadedBytes = downloadedBytes
  }

  download(ticket, platform, runtime, { signal: controller.signal, timeout: prepareTimeout, onProgress }).then(result => {
    if (jobs.get(id) !== job) {
      void result.cleanup().catch(() => {})
      return
    }
    job.path = result.path
    job.cleanup = result.cleanup
    job.status = { state: 'ready', sizeBytes: result.size }
    job.expiresAt = Date.now() + keepUnclaimedFor
    // The speed tells whether the platform throttles long downloads. The line leaves out the link.
    console.error(`job ready bytes=${result.size} ms=${Math.round(performance.now() - started)}`)
  }, (error: unknown) => {
    const failure = error instanceof ExtractionFailure ? error : new ExtractionFailure('UPSTREAM_ERROR', 'internal')
    console.error(`job failed code=${failure.code} diagnostic=${failure.diagnostic ?? 'none'} ` +
      `downloaded=${job.status.state === 'preparing' ? job.status.downloadedBytes : 0} ms=${Math.round(performance.now() - started)}`)
    if (jobs.get(id) !== job) return
    job.status = { state: 'failed', code: failure.code, diagnostic: failure.diagnostic, platform }
    job.expiresAt = Date.now() + keepFailureFor
  })
  return job.status
}

/** Reads a job's status. Asking about a preparing job keeps it alive. */
export function jobStatus(id: string): JobStatus | undefined {
  const job = jobs.get(id)
  if (!job) return
  job.lastSeenAt = Date.now()
  return job.status
}

/** Opens a new read stream of a finished file, or returns `undefined` when the job has no finished file. */
export function openJobFile(id: string, signal: AbortSignal): { stream: ReadStream, size: number } | undefined {
  const job = jobs.get(id)
  if (job?.status.state !== 'ready' || !job.path) return
  const stream = createReadStream(job.path, { signal })
  job.readers += 1
  stream.once('close', () => {
    job.readers -= 1
    job.expiresAt = Date.now() + keepFetchedFor
  })
  return { stream, size: job.status.sizeBytes }
}
