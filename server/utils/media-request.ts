import type { H3Event } from 'h3'
import type { DownloaderStateBinding, ExtractorService } from '#shared/extraction'
import { MediaFailure } from '../services/media'
import { remoteExtractor } from '../services/video-extractor'
import type { ExtractorOptions } from '../services/video-extractor'

export function mediaRequest(event: H3Event) {
  const context = (event.context.cloudflare ?? event.context._platform?.cloudflare) as {
    request?: Request
    env?: { DOWNLOADER?: { getByName(name: string): DownloaderStateBinding }, EXTRACTOR?: ExtractorService }
  } | undefined
  const env = context?.env
  return {
    signal: context?.request?.signal ?? new AbortController().signal,
    // One state object holds every ticket and rate limit, so all requests address it by the same name.
    extractor: (options?: ExtractorOptions) => remoteExtractor({ state: env?.DOWNLOADER?.getByName('beta'), service: env?.EXTRACTOR },
      context?.request?.headers.get('CF-Connecting-IP') || 'unknown', options)
  }
}

export async function readLink(event: H3Event): Promise<unknown> {
  try {
    const data = await readBody<{ url?: unknown }>(event)
    return data?.url
  } catch {
    throw new MediaFailure('INVALID_LINK')
  }
}

export function mediaHttpError(error: unknown) {
  const failure = error instanceof MediaFailure ? error : new MediaFailure('UPSTREAM_ERROR')
  return createError({ statusCode: failure.status, statusMessage: failure.message, data: { code: failure.code } })
}
