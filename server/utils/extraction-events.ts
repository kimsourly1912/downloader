import type { H3Event } from 'h3'
import type { VideoPlatform } from '../../shared/types/media.ts'

/** One extraction attempt as seen by the Worker. It holds no link, title, or visitor address. */
export interface ExtractionEvent {
  platform: VideoPlatform
  operation: 'inspect' | 'download'
  /** `ok`, or the public error code that the visitor saw. */
  outcome: string
  /** The internal reason from `extractorDiagnostic`, such as `bot-check` or `client-fallback`. */
  diagnostic?: string
  cache?: 'hit' | 'miss' | 'shared'
  container?: 'warm' | 'cold'
  extractorMs?: number
  containerMs?: number
}

interface AnalyticsEngineDataset {
  writeDataPoint(point: { indexes?: string[], blobs?: string[], doubles?: number[] }): void
}

/**
 * Maps an event to Analytics Engine's positional columns. Queries depend on this order, so append new
 * fields instead of reordering them. See docs/cloudflare-beta.md for the query.
 */
export function extractionDataPoint(event: ExtractionEvent) {
  return {
    indexes: [event.platform],
    blobs: [event.platform, event.operation, event.outcome, event.diagnostic ?? '', event.cache ?? '', event.container ?? ''],
    doubles: [event.extractorMs ?? -1, event.containerMs ?? -1]
  }
}

/** Records the outcome without waiting. Measurement never changes the response, so failures are ignored. */
export function recordExtraction(h3Event: H3Event, event: ExtractionEvent) {
  const context = (h3Event.context.cloudflare ?? h3Event.context._platform?.cloudflare) as
    { env?: { EXTRACTIONS?: AnalyticsEngineDataset } } | undefined
  try {
    context?.env?.EXTRACTIONS?.writeDataPoint(extractionDataPoint(event))
  } catch {
    // Analytics Engine is best effort. A missing or failing dataset must not fail a download.
  }
}
