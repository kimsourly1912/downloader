import { createReadStream } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { maxTransferMs, positiveInteger, resolveVideoLink, validInfoKey, validSelection, validTicketId } from '../shared/extraction.ts'
import type { MediaTicket, VideoLink } from '../shared/extraction.ts'
import { startEgressProxy } from './egress-proxy.ts'
import { download, ExtractionFailure, inspect } from './extractor.ts'
import type { ExtractorRuntime } from './extractor.ts'
import { activeJobs, jobStatus, maxJobs, openJobFile, startJob, sweepJobs } from './jobs.ts'

const egress = await startEgressProxy()
const runtime: ExtractorRuntime = { proxy: egress.url, cacheDir: await mkdtemp(join(tmpdir(), 'yt-dlp-cache-')) }
/** Inspections are short and use no media disk, so they have their own limit and are not blocked by long downloads. */
const maxInspections = 2
/** Inspections and downloads that hold the whole request open. Background jobs are counted in `jobs.ts`. */
const running = { inspect: 0, download: 0 }
const jobPath = /^\/jobs\/([a-f\d-]{36})(\/file)?$/

setInterval(() => sweepJobs(), 10_000).unref()

async function readTicket(request: IncomingMessage) {
  const parts: Buffer[] = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += bytes.length
    if (length > 8192) { request.resume(); throw new ExtractionFailure('INVALID_LINK') }
    parts.push(bytes)
  }
  const data = JSON.parse(Buffer.concat(parts).toString('utf8')) as Partial<MediaTicket>
  const link = resolveVideoLink(data?.url)
  if (!link) throw new ExtractionFailure('INVALID_LINK')
  return { data, link }
}

function checkedTicket(data: Partial<MediaTicket>, link: VideoLink): MediaTicket {
  if (!validSelection(data.selection) || typeof data.audioRequired !== 'boolean' ||
      (data.resolution !== null && (!positiveInteger(data.resolution?.width) || !positiveInteger(data.resolution?.height))) ||
      (data.infoKey !== undefined && !validInfoKey(data.infoKey)) ||
      (data.sizeBytes !== undefined && data.sizeBytes !== null && !positiveInteger(data.sizeBytes))) {
    throw new ExtractionFailure('NO_FORMAT')
  }
  return { url: link.url, selection: data.selection, audioRequired: data.audioRequired, resolution: data.resolution,
    sizeBytes: data.sizeBytes ?? null, infoKey: data.infoKey }
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

/** Streams a checked MP4. A visitor who stops receiving would otherwise hold a slot until the transfer deadline. */
async function sendFile(response: ServerResponse, file: { stream: Readable, size: number }, controller: AbortController) {
  response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': file.size,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  response.setTimeout(60_000, () => { controller.abort(); response.destroy() })
  await pipeline(file.stream, response)
}

async function handleJob(request: IncomingMessage, response: ServerResponse, id: string, file: boolean, signal: AbortSignal,
  controller: AbortController) {
  if (request.method === 'GET' && file) {
    const opened = openJobFile(id, signal)
    if (!opened) return void response.writeHead(404, { 'X-Downloader-Error': 'EXPIRED' }).end()
    return sendFile(response, opened, controller)
  }
  if (request.method === 'GET') {
    const status = jobStatus(id)
    if (!status) return void response.writeHead(404, { 'X-Downloader-Error': 'EXPIRED' }).end()
    return sendJson(response, 200, status)
  }
  const { data, link } = await readTicket(request)
  const ticket = checkedTicket(data, link)
  const existing = jobStatus(id)
  if (existing) return sendJson(response, 200, existing)
  sweepJobs()
  if (activeJobs() + running.download >= maxJobs) return void response.writeHead(429, { 'X-Downloader-Error': 'BUSY' }).end()
  sendJson(response, 202, startJob(id, ticket, link.platform, runtime))
}

const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
  const url = request.url || ''
  if (request.method === 'GET' && url === '/') {
    response.writeHead(200).end('ready')
    return
  }
  const job = jobPath.exec(url)
  const jobId = job && validTicketId(job[1]) ? job[1] : undefined
  const route = jobId ? 'job' : request.method === 'POST' && (url === '/inspect' || url === '/download') ? url.slice(1) as 'inspect' | 'download' : undefined
  const validMethod = route === 'job' ? request.method === 'GET' || (request.method === 'POST' && !job?.[2]) : !!route
  if (!route || !validMethod) {
    response.writeHead(404).end()
    return
  }
  if ((route === 'inspect' && running.inspect >= maxInspections) ||
      (route === 'download' && activeJobs() + running.download >= maxJobs)) {
    response.writeHead(429, { 'X-Downloader-Error': 'BUSY' }).end()
    return
  }

  if (route !== 'job') running[route] += 1
  const controller = new AbortController()
  response.once('close', () => controller.abort())
  const deadline = setTimeout(() => { controller.abort(); response.destroy() }, maxTransferMs)
  const started = performance.now()
  let inspectionStart: number | undefined
  let cleanup: (() => Promise<void>) | undefined
  try {
    if (route === 'job') {
      await handleJob(request, response, jobId!, !!job?.[2], controller.signal, controller)
      return
    }
    const { data, link } = await readTicket(request)
    if (route === 'inspect') {
      inspectionStart = performance.now()
      const { source, clientFallback } = await inspect(link, runtime, controller.signal)
      const extractorMs = Math.round(performance.now() - inspectionStart)
      sendJson(response, 200, { ...source, extractorMs, clientFallback })
      return
    }

    // The synchronous download remains for download links issued before background jobs existed.
    const result = await download(checkedTicket({ ...data, sizeBytes: null }, link), link.platform, runtime,
      { signal: controller.signal, timeout: 10 * 60_000 })
    cleanup = result.cleanup
    await sendFile(response, { stream: createReadStream(result.path, { signal: controller.signal }), size: result.size }, controller)
  } catch (error) {
    const code = error instanceof ExtractionFailure ? error.code : error instanceof SyntaxError ? 'INVALID_LINK' : 'UPSTREAM_ERROR'
    const diagnostic = error instanceof ExtractionFailure ? error.diagnostic : 'internal'
    // One line without the link, so container logs show why a request failed without recording what was requested.
    console.error(`${route} failed code=${code} diagnostic=${diagnostic ?? 'none'} ms=${Math.round(performance.now() - started)}` +
      ` streaming=${response.headersSent}`)
    if (!response.headersSent && !response.destroyed) {
      if (inspectionStart !== undefined) response.setHeader('X-Extractor-Ms', Math.round(performance.now() - inspectionStart))
      if (diagnostic) response.setHeader('X-Extractor-Diagnostic', diagnostic)
      response.writeHead(422, { 'X-Downloader-Error': code, 'Cache-Control': 'no-store' }).end()
    } else if (!response.destroyed) response.destroy()
  } finally {
    clearTimeout(deadline)
    if (route !== 'job') running[route] -= 1
    void cleanup?.().catch(() => {})
  }
})

server.listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1')
