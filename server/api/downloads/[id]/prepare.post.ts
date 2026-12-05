import { validTicketId } from '#shared/extraction'
import type { DownloadProgress } from '#shared/types/media'
import { MediaFailure } from '../../../services/media'

/** Starts preparing a download in the background. Calling it again for the same ticket reports the same job. */
export default defineEventHandler(async (event): Promise<DownloadProgress> => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  try {
    const id = getRouterParam(event, 'id') || ''
    if (!validTicketId(id)) throw new MediaFailure('EXPIRED')
    const { signal, extractor } = mediaRequest(event)
    return await (await extractor()).prepare(id, signal)
  } catch (error) {
    // A failed preparation is the download's outcome, so it is recorded like a failed download.
    if (error instanceof MediaFailure && error.platform) {
      recordExtraction(event, { platform: error.platform, operation: 'download', outcome: error.code, diagnostic: error.diagnostic })
    }
    throw mediaHttpError(error)
  }
})
