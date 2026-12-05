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
    throw mediaHttpError(error)
  }
})
