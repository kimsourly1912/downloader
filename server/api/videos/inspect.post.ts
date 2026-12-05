import { inspectVideo, MediaFailure } from '../../services/media'
import type { InspectionTiming } from '#shared/extraction'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  let timing: InspectionTiming | undefined
  try {
    const { signal, extractor } = mediaRequest(event)
    const url = await readLink(event)
    const video = await inspectVideo(url, await extractor(), signal, (result) => {
      timing = result
      const metrics = [`inspect_cache;desc="${result.cache}"`]
      if (result.extractorMs !== undefined) {
        const detail = result.diagnostic ? `;desc="${result.diagnostic}"` : ''
        metrics.push(`platform_lookup;dur=${result.extractorMs}${detail}`)
      }
      if (result.containerMs !== undefined) {
        const overhead = Math.max(0, result.containerMs - (result.extractorMs ?? 0))
        const detail = result.container ? `;desc="${result.container}"` : ''
        metrics.push(`${result.extractorMs === undefined ? 'container_total' : 'container_overhead'};dur=${overhead}${detail}`)
      }
      setResponseHeader(event, 'Server-Timing', metrics.join(', '))
    })
    recordExtraction(event, { platform: video.platform, operation: 'inspect', outcome: 'ok', ...timing })
    return video
  } catch (error) {
    // Only failures after the link resolved say anything about the platform. Invalid links and rate limits do not.
    if (error instanceof MediaFailure && error.platform) {
      recordExtraction(event, { platform: error.platform, operation: 'inspect', outcome: error.code,
        ...timing, diagnostic: timing?.diagnostic ?? error.diagnostic })
    }
    throw mediaHttpError(error)
  }
})
