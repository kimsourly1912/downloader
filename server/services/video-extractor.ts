import { extractorOrigin, resolveVideoLink, validInfoKey } from '#shared/extraction'
import type { DownloaderStateBinding, ExtractorService, InspectionResult, JobStatus, MediaTicket, SourceVideo } from '#shared/extraction'
import { platformNames } from '#shared/types/media'
import type { DownloadProgress, VideoPlatform } from '#shared/types/media'
import { chooseFormats } from '#shared/video-formats'
import { streamFacebookMp4 } from './facebook-cdn'
import { extractorFailure, MediaFailure } from './media'

export interface VideoExtractor {
  inspect(url: string, signal: AbortSignal): Promise<InspectionResult>
  remember(tickets: MediaTicket[]): Promise<string[]>
  /** Starts preparing the ticket's file in the background, or reports the job that already exists. */
  prepare(id: string, signal: AbortSignal): Promise<DownloadProgress>
  /** Reports a started job. Throws the job's failure, or `EXPIRED` when no job exists. */
  progress(id: string, signal: AbortSignal): Promise<DownloadProgress>
  download(id: string, signal: AbortSignal): Promise<{ response: Response, platform: VideoPlatform }>
}

export interface ExtractorOptions {
  /**
   * Counts the request against the visitor's per-minute limit. Progress checks repeat every few seconds while a
   * file is prepared, so they are not counted. They only read state that a counted request created.
   */
  rateLimited?: boolean
}

function publicProgress(status: JobStatus): DownloadProgress {
  if (status.state === 'failed') {
    const failure = extractorFailure(status.code, status.diagnostic)
    if (status.platform in platformNames) failure.platform = status.platform
    throw failure
  }
  if (status.state === 'ready') return { state: 'ready' }
  return { state: 'preparing', downloadedBytes: status.downloadedBytes, totalBytes: status.totalBytes }
}

export interface ExtractorBindings {
  /** Tickets, rate limits, and the shared inspection cache. */
  state?: DownloaderStateBinding
  /** The native extractor adapter. Media streams from it to the Worker directly, not through the Durable Object. */
  service?: ExtractorService
}

export async function remoteExtractor(bindings: ExtractorBindings, client: string,
  options: ExtractorOptions = {}): Promise<VideoExtractor> {
  const { rateLimited = true } = options
  const { state, service } = bindings
  if (!state || !service) throw new MediaFailure('TOOL_UNAVAILABLE')
  if (rateLimited && !await state.consume(client)) throw new MediaFailure('BUSY')

  async function invoke(path: string, body: object | null, signal: AbortSignal) {
    const response = await service!.fetch(new Request(`${extractorOrigin}${path}`, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal
    } : { signal }))
    if (!response.ok) {
      const failure = extractorFailure(response.headers.get('X-Downloader-Error'), response.headers.get('X-Extractor-Diagnostic'))
      await response.body?.cancel()
      throw failure
    }
    return response
  }

  async function activeTicket(id: string) {
    const ticket = await state!.lookup(id)
    const link = ticket && resolveVideoLink(ticket.url)
    if (!ticket || !link) throw new MediaFailure('EXPIRED')
    return { ticket, platform: link.platform }
  }

  return {
    async inspect(url, signal) {
      signal.throwIfAborted()
      try {
        const result: InspectionResult = await state.inspectCached(url)
        if (result.timing && ('video' in result || result.failure)) return result
      } catch {
        signal.throwIfAborted()
      }
      const start = performance.now()
      const response = await invoke('/inspect', { url }, signal)
      const source = await response.json() as SourceVideo
      const choices = chooseFormats(source)
      const timing = { cache: 'miss' as const, containerMs: Math.round(performance.now() - start) }
      if (typeof choices === 'string') return { failure: choices, timing }
      const infoKey = validInfoKey(source.infoKey) ? source.infoKey : undefined
      return { video: { title: source.title, thumbnail: source.thumbnail, duration: source.duration, infoKey, choices }, timing }
    },
    remember: tickets => state.remember(tickets),
    async prepare(id, signal) {
      const { ticket, platform } = await activeTicket(id)
      // The Worker streams a Facebook CDN file itself, and checks that it can when the download starts.
      if (ticket.mediaUrl) return { state: 'ready' }
      try {
        const response = await invoke(`/jobs/${id}`, ticket, signal)
        return publicProgress(await response.json() as JobStatus)
      } catch (error) {
        if (error instanceof MediaFailure) error.platform = platform
        throw error
      }
    },
    async progress(id, signal) {
      const response = await invoke(`/jobs/${id}`, null, signal)
      return publicProgress(await response.json() as JobStatus)
    },
    async download(id, signal) {
      const { ticket, platform } = await activeTicket(id)
      const direct = platform === 'facebook' ? await streamFacebookMp4(ticket, signal) : undefined
      if (direct?.response) return { response: direct.response, platform }
      signal.throwIfAborted()
      const start = performance.now()
      // A prepared file streams at once. Without a job, for example from a page loaded before jobs existed,
      // the container prepares the file inside this request as before.
      const prepared = await service.fetch(new Request(`${extractorOrigin}/jobs/${id}/file`, { signal }))
      if (prepared.ok) {
        const headers = new Headers(prepared.headers)
        headers.set('Server-Timing', `container;dur=${Math.round(performance.now() - start)};desc="prepared"`)
        return { response: new Response(prepared.body, { status: prepared.status, headers }), platform }
      }
      await prepared.body?.cancel()
      const response = await invoke('/download', ticket, signal).catch((error: unknown) => {
        if (signal.aborted) throw error
        const failure = error instanceof MediaFailure ? error : new MediaFailure('UPSTREAM_ERROR', 'transport')
        if (!(error instanceof MediaFailure)) console.error('Downloader container download failed', error instanceof Error ? error.name : 'UnknownError')
        failure.containerMs = Math.round(performance.now() - start)
        failure.platform = platform
        throw failure
      })
      const headers = new Headers(response.headers)
      const detail = direct ? `;desc="${direct.fallback}"` : ''
      headers.set('Server-Timing', `container;dur=${Math.round(performance.now() - start)}${detail}`)
      return { response: new Response(response.body, { status: response.status, headers }), platform }
    }
  }
}
