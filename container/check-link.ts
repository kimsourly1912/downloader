// Operator check for the VPS: runs one real link through the running adapter the way the Worker does, from the
// server's own address and through the egress allowlist. It inspects the link, downloads the smallest offered
// quality, or the largest with --largest, and reports the result. The adapter checks the file's streams before it
// sends it.
//
//   docker compose exec extractor node container/check-link.ts '<video link>' [--largest]
//
// It prints the title and timings, never the link, so its output can be shared.
import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { resolveVideoLink, validInfoKey } from '../shared/extraction.ts'
import type { JobStatus, SourceVideo } from '../shared/extraction.ts'
import { chooseFormats } from '../shared/video-formats.ts'

const origin = `http://127.0.0.1:${process.env.PORT || 3000}`

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`${origin}${path}`, init)
  if (!response.ok) {
    await response.body?.cancel()
    const code = response.headers.get('X-Downloader-Error') ?? response.status
    throw new Error(`${path.split('/')[1]} failed: ${code} (${response.headers.get('X-Extractor-Diagnostic') ?? 'no diagnostic'})`)
  }
  return response
}

const post = (path: string, body: object) =>
  request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

async function check(input: string | undefined, largest: boolean) {
  const link = resolveVideoLink(input)
  if (!link) throw new Error('Pass a supported Facebook, YouTube, or TikTok video link.')

  let started = performance.now()
  const source = await (await post('/inspect', { url: link.url })).json() as SourceVideo & { clientFallback?: boolean }
  const choices = chooseFormats(source)
  if (typeof choices === 'string') throw new Error(`inspect found no usable format: ${choices}`)
  const labels = choices.map(choice => choice.resolution ? `${Math.min(choice.resolution.width, choice.resolution.height)}p`
    : choice.sourceQuality ?? 'source')
  console.log(`inspect ok in ${Math.round(performance.now() - started)} ms${source.clientFallback ? ' (client fallback)' : ''}`)
  console.log(`  ${link.platform}: ${source.title} | qualities: ${labels.join(', ')}`)

  const index = largest ? 0 : choices.length - 1
  const choice = choices[index]!
  // The same background job the app's download button starts, with the same deadlines.
  const job = `/jobs/${randomUUID()}`
  started = performance.now()
  let status = await (await post(job, {
    url: link.url, selection: choice.selection, audioRequired: choice.audioRequired, resolution: choice.resolution,
    infoKey: validInfoKey(source.infoKey) ? source.infoKey : undefined
  })).json() as JobStatus
  let reported = 0
  while (status.state === 'preparing') {
    await setTimeout(2000)
    status = await (await request(job)).json() as JobStatus
    if (status.state === 'preparing' && performance.now() - reported > 30_000) {
      reported = performance.now()
      console.log(`  preparing: ${(status.downloadedBytes / 1_048_576).toFixed(0)} MB fetched`)
    }
  }
  if (status.state === 'failed') throw new Error(`download failed: ${status.code} (${status.diagnostic ?? 'no diagnostic'})`)
  const prepared = (performance.now() - started) / 1000

  started = performance.now()
  const file = await request(`${job}/file`)
  let bytes = 0
  for await (const chunk of file.body!) bytes += chunk.length
  const sent = (performance.now() - started) / 1000
  console.log(`download ok: ${labels[index]}, ${(bytes / 1_048_576).toFixed(1)} MB prepared in ${prepared.toFixed(1)} s` +
    ` (${(bytes * 8 / 1_000_000 / prepared).toFixed(1)} Mbps from the platform)`)
  if (bytes !== status.sizeBytes) throw new Error(`file transfer incomplete: ${bytes} of ${status.sizeBytes} bytes in ${sent.toFixed(1)} s`)
}

try {
  await check(process.argv[2], process.argv[3] === '--largest')
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
