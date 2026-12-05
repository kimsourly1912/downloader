import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

async function setup(t, live) {
  const temp = await mkdtemp(join(tmpdir(), 'downloader-runtime-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  let ytdlp = process.env.YTDLP_BIN || 'yt-dlp'
  if (!live) {
    ytdlp = join(temp, 'yt-dlp.mjs')
    await copyFile('tests/fixture-yt-dlp.mjs', ytdlp)
    await chmod(ytdlp, 0o700)
    for (const [width, height] of [[320, 180], [640, 360]]) {
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=15`,
        '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac',
        '-movflags', '+faststart', join(temp, `${height}.mp4`)])
    }
  }

  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolveClose => socket.close(resolveClose))
  const origin = `http://127.0.0.1:${port}`
  const adapter = spawn(process.execPath, ['container/main.ts'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), TMPDIR: temp, YTDLP_BIN: ytdlp, DOWNLOADER_TEST_FIXTURE: temp }, stdio: ['ignore', 'ignore', 'inherit']
  })
  t.after(async () => {
    if (adapter.exitCode === null) { adapter.kill(); await once(adapter, 'exit') }
  })
  for (let attempt = 0; ; attempt++) {
    const readiness = await fetch(origin).catch(() => null)
    if (readiness?.ok) { await readiness.body.cancel(); break }
    if (attempt === 49 || adapter.exitCode !== null) throw new Error('Extractor did not become ready')
    await new Promise(ready => setTimeout(ready, 100))
  }

  const bundle = await build({ entryPoints: ['cloudflare/worker.ts'], bundle: true, write: false, format: 'esm',
    platform: 'neutral', external: ['cloudflare:*', 'node:*'], logLevel: 'silent', plugins: [{ name: 'container-binding',
      setup(plugin) {
        // Workerd runs the production Worker and Durable Object. Substitute only the SDK's VM transport.
        plugin.onResolve({ filter: /^@cloudflare\/containers$/ }, () => ({ path: 'container-binding', namespace: 'test' }))
        plugin.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
          import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
          export class Container extends DurableObject { fetch(request) { return this.env.EXTRACTOR.fetch(request) } }
          export class ContainerProxy extends WorkerEntrypoint {}` }))
      }
    }] })
  const fallbackRequests = []
  const upstreamRequests = []
  const inspections = []
  const options = convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-11-23', compatibilityFlags: ['nodejs_compat'],
    resourcePersistencePath: join(temp, 'worker-state'),
    durableObjects: { DOWNLOADER: { className: 'DownloaderContainer', useSQLite: true } },
    // Exercises the real writeDataPoint call. Miniflare discards the points.
    analyticsEngineDatasets: { EXTRACTIONS: { dataset: 'downloader_extractions' } },
    outboundService: live ? undefined : async request => {
      const url = new URL(request.url)
      upstreamRequests.push(url.href)
      if (url.href === 'https://video.fbcdn.net/standard.mp4') {
        return new Response(null, { status: 302, headers: { Location: 'https://example.org/other.mp4' } })
      }
      assert.equal(url.href, 'https://video.fbcdn.net/high.mp4')
      const bytes = await readFile(join(temp, '360.mp4'))
      return new Response(bytes, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) } })
    },
    serviceBindings: {
      EXTRACTOR: async request => {
        const path = new URL(request.url).pathname
        if (path === '/download') fallbackRequests.push(path)
        if (path === '/inspect') {
          const { url } = await request.clone().json()
          inspections.push(url)
          if (url.includes('Concurrent')) await new Promise(resolve => setTimeout(resolve, 150))
        }
        return fetch(new URL(path, origin), {
          method: request.method, headers: request.headers, body: request.body, duplex: 'half'
        })
      },
      ASSETS: async request => new Response(await readFile(resolve('.output/public', `.${new URL(request.url).pathname}`)))
    }
  })
  let runtime = new Miniflare(options)
  t.after(() => runtime.dispose())
  const request = (path, options = {}) => runtime.dispatchFetch(`https://downloader.test${path}`, {
    ...options, headers: { Accept: 'application/json', ...options.headers }
  })
  const restartWorker = async () => {
    await runtime.dispose()
    runtime = new Miniflare(options)
  }
  const extractorCalls = async () => (await readFile(join(temp, 'calls.log'), 'utf8').catch(() => '')).trim().split('\n')
  return { request, origin, temp, upstreamRequests, fallbackRequests, inspections, restartWorker, extractorCalls }
}

function inspect(request, url) {
  return request('/api/videos/inspect', { method: 'POST', body: JSON.stringify({ url }), headers: { 'Content-Type': 'application/json' } })
}

test('public Worker streams compatible MP4s and falls back for unsafe CDN redirects', { timeout: 45_000 }, async t => {
  const { request, temp, upstreamRequests, fallbackRequests } = await setup(t, false)
  const homepage = await request('/')
  assert.equal(homepage.status, 200)
  assert.match(await homepage.text(), /Save a video/)
  // The browser download page is a client route served by the same Worker.
  const lite = await request('/lite')
  assert.equal(lite.status, 200)
  await lite.body.cancel()
  const css = (await readdir('.output/public/_nuxt')).find(name => name.endsWith('.css'))
  assert.equal((await request(`/_nuxt/${css}`)).status, 200)
  assert.equal((await inspect(request, 'x'.repeat(4100))).status, 400)
  assert.equal((await inspect(request, 'https://example.test/video')).status, 400)
  assert.equal((await inspect(request, 'https://www.facebook.com/reel/404/')).status, 422)
  const result = await inspect(request, 'https://www.facebook.com/share/v/Fixture/')
  assert.equal(result.status, 200)
  const video = await result.json()
  assert.equal(video.platform, 'facebook')
  assert.deepEqual(video.qualities.map(quality => quality.resolution.height), [360, 180])
  for (const quality of video.qualities) {
    const returned = await request(`/api/downloads/${quality.id}`)
    assert.equal(returned.status, 200)
    assert.equal(returned.headers.get('Content-Type'), 'video/mp4')
    assert.deepEqual(Buffer.from(await returned.arrayBuffer()), await readFile(join(temp, `${quality.resolution.height}.mp4`)))
  }
  assert.equal((await request('/api/downloads/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).status, 410)

  const direct = await inspect(request, 'https://www.facebook.com/share/r/SourceQuality/')
  assert.equal(direct.status, 200)
  const { qualities } = await direct.json()
  assert.deepEqual(qualities.map(quality => quality.sourceQuality), ['hd', 'sd'])
  assert.ok(qualities.every(quality => quality.resolution === null))

  const filenames = new Set()
  const previousFallbacks = fallbackRequests.length
  for (const quality of [qualities[0], qualities[1], qualities[0]]) {
    const file = await request(`/api/downloads/${quality.id}`)
    assert.equal(file.status, 200)
    if (quality.sourceQuality === 'hd') assert.match(file.headers.get('Server-Timing'), /facebook_cdn/)
    else assert.match(file.headers.get('Server-Timing'), /^container;dur=\d+;desc="upstream_status"$/)
    const filename = file.headers.get('Content-Disposition')
    assert.match(filename, /^attachment; filename="facebook-video-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.mp4"$/)
    filenames.add(filename)
    const height = quality.sourceQuality === 'hd' ? 360 : 180
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), await readFile(join(temp, `${height}.mp4`)))
  }
  assert.equal(filenames.size, 3)
  assert.equal(fallbackRequests.length, previousFallbacks + 1)
  assert.deepEqual(upstreamRequests, [
    'https://video.fbcdn.net/high.mp4', 'https://video.fbcdn.net/standard.mp4', 'https://video.fbcdn.net/high.mp4'
  ])

  const duplicate = await inspect(request, 'https://www.facebook.com/share/r/SourceQualityDuplicate/')
  assert.equal(duplicate.status, 200)
  assert.deepEqual((await duplicate.json()).qualities.map(quality => quality.sourceQuality), ['hd'])
})

test('shares inspections, gives cache hits fresh tickets, and keeps tickets across Worker restarts', { timeout: 45_000 }, async t => {
  const { request, inspections, restartWorker, fallbackRequests } = await setup(t, false)
  const url = 'https://www.facebook.com/share/r/SourceQualityConcurrent/'
  const first = await Promise.all([inspect(request, url), inspect(request, url)])
  for (const res of first) assert.equal(res.status, 200)
  assert.deepEqual(first.map(res => res.headers.get('Server-Timing').match(/desc="(miss|shared)"/)?.[1]).sort(), ['miss', 'shared'])
  assert.ok(first.some(res => /platform_lookup;dur=\d+/.test(res.headers.get('Server-Timing'))))
  assert.deepEqual(inspections, [url])
  const repeated = await inspect(request, url)
  assert.equal(repeated.headers.get('Server-Timing'), 'inspect_cache;desc="hit"')
  assert.deepEqual(inspections, [url])
  const earlier = await first[0].json()
  await first[1].body.cancel()
  const cached = await repeated.json()
  assert.notEqual(cached.qualities[0].id, earlier.qualities[0].id)

  await restartWorker()
  const download = await request(`/api/downloads/${cached.qualities[0].id}`)
  assert.equal(download.status, 200)
  assert.match(download.headers.get('Server-Timing'), /facebook_cdn/)
  await download.body.cancel()
  assert.equal(fallbackRequests.length, 0)

  const failing = 'https://www.facebook.com/reel/404/'
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await inspect(request, failing)
    assert.equal(res.status, 422)
    await res.body.cancel()
  }
  assert.deepEqual(inspections, [url, failing, failing])
})

test('YouTube and TikTok use format selections, normalized links and platform filenames', { timeout: 45_000 }, async t => {
  const { request, origin, temp, inspections, upstreamRequests, extractorCalls } = await setup(t, false)
  const links = [
    ['youtube', 'https://youtu.be/abcdefghijk?si=share', 'https://www.youtube.com/watch?v=abcdefghijk', 'i.ytimg.com', [360, 180]],
    // TikTok dimensions are not trusted, so it offers the best source format without a resolution label.
    ['tiktok', 'https://vm.tiktok.com/Z123/?_r=1', 'https://vm.tiktok.com/Z123/', 'image.tiktokcdn.com', [null]]
  ]
  for (const [platform, link, normalized, thumbnail, heights] of links) {
    const response = await inspect(request, link)
    assert.equal(response.status, 200, await response.clone().text())
    const video = await response.json()
    assert.equal(video.platform, platform)
    assert.equal(new URL(video.thumbnail).hostname, thumbnail)
    assert.equal(inspections.at(-1), normalized)
    assert.deepEqual(video.qualities.map(quality => quality.resolution?.height ?? null), heights)
    const download = await request(`/api/downloads/${video.qualities[0].id}`)
    assert.equal(download.status, 200)
    assert.match(download.headers.get('Content-Disposition'), new RegExp(`^attachment; filename="${platform}-video-[a-f0-9-]{36}\\.mp4"$`))
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), await readFile(join(temp, '360.mp4')))
    // The download reuses the saved inspection instead of extracting the page again.
    const inspection = platform === 'youtube' ? 'inspect-visionos' : 'inspect'
    assert.deepEqual((await extractorCalls()).slice(-2), [`${inspection} ${normalized}`, `download-info ${normalized}`])
  }

  // A visionOS response without a usable MP4 is inspected again with yt-dlp's default clients.
  const fallback = await inspect(request, 'https://www.youtube.com/watch?v=cdefghijklm')
  assert.equal(fallback.status, 200)
  assert.match(fallback.headers.get('Server-Timing'), /platform_lookup;dur=\d+;desc="client-fallback"/)
  assert.deepEqual((await fallback.json()).qualities.map(quality => quality.resolution?.height), [360, 180])
  assert.deepEqual((await extractorCalls()).slice(-2), ['inspect-visionos https://www.youtube.com/watch?v=cdefghijklm',
    'inspect https://www.youtube.com/watch?v=cdefghijklm'])

  // A format with only a bitrate is estimated from the duration and left out when it would exceed the file limit.
  const long = await (await inspect(request, 'https://www.youtube.com/watch?v=efghijklmno')).json()
  assert.deepEqual(long.qualities.map(quality => [quality.resolution.height, quality.sizeBytes]), [[720, 292_000_000]])

  // A failed download names its reason in Server-Timing, and the visitor sees the matching message.
  const oversized = await (await inspect(request, 'https://www.youtube.com/watch?v=defghijklmn')).json()
  const failed = await request(`/api/downloads/${oversized.qualities[0].id}`)
  assert.equal(failed.status, 422)
  assert.match(failed.headers.get('Server-Timing'), /^container;dur=\d+;desc="file-too-large"$/)
  assert.equal((await failed.json()).data.code, 'NO_FORMAT')

  // A key the container no longer holds falls back to a fresh extraction. Malformed keys are rejected.
  const ticket = { url: 'https://www.youtube.com/watch?v=abcdefghijk', selection: '134+140', audioRequired: true, resolution: null }
  const direct = body => fetch(`${origin}/download`, { method: 'POST', body: JSON.stringify({ ...ticket, ...body }) })
  const unknown = await direct({ infoKey: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })
  assert.equal(unknown.status, 200)
  await unknown.body.cancel()
  assert.equal((await extractorCalls()).at(-1), `download-url ${ticket.url}`)
  const malformed = await direct({ infoKey: '../info' })
  assert.equal(malformed.status, 422)
  assert.equal(malformed.headers.get('X-Downloader-Error'), 'NO_FORMAT')
  const blocked = await inspect(request, 'https://www.youtube.com/shorts/bcdefghijkl')
  assert.equal(blocked.status, 503)
  assert.equal((await blocked.json()).data.code, 'UPSTREAM_RESTRICTED')
  assert.match(blocked.headers.get('Server-Timing'), /platform_lookup;dur=\d+;desc="bot-check"/)
  const upstream = await inspect(request, 'https://www.tiktok.com/@test/video/429')
  assert.equal(upstream.status, 503)
  assert.equal(JSON.parse(await upstream.clone().text()).data.code, 'UPSTREAM_RESTRICTED')
  assert.match(upstream.headers.get('Server-Timing'), /platform_lookup;dur=\d+;desc="http-429"/)
  assert.doesNotMatch(await upstream.text(), /secret=private|Too Many Requests/)
  assert.deepEqual(upstreamRequests, [])
})

test('long downloads are prepared in the background with progress, then streamed', { timeout: 45_000 }, async t => {
  const { request, origin, temp, extractorCalls } = await setup(t, false)
  const prepare = id => request(`/api/downloads/${id}/prepare`, { method: 'POST' })
  const progress = id => request(`/api/downloads/${id}/progress`)
  const video = await (await inspect(request, 'https://www.youtube.com/watch?v=fghijklmnop')).json()
  const { id } = video.qualities[0]

  const started = await prepare(id)
  assert.equal(started.status, 200)
  assert.deepEqual(await started.json(), { state: 'preparing', downloadedBytes: 0, totalBytes: null })
  // The fixture reports 1000 bytes for each of the two tracks before it finishes.
  let status
  for (let attempt = 0; attempt < 50; attempt++) {
    status = await (await progress(id)).json()
    if (status.state === 'preparing' && status.downloadedBytes === 2000) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.deepEqual(status, { state: 'preparing', downloadedBytes: 2000, totalBytes: null })
  // Asking again reports the same job instead of starting a second download.
  assert.equal((await (await prepare(id)).json()).state, 'preparing')
  while (status.state === 'preparing') {
    await new Promise(resolve => setTimeout(resolve, 100))
    status = await (await progress(id)).json()
  }
  assert.deepEqual(status, { state: 'ready' })
  assert.equal((await extractorCalls()).filter(call => call.startsWith('download')).length, 1)

  // The prepared file can be fetched more than once, for example when a download manager retries it.
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = await request(`/api/downloads/${id}`)
    assert.equal(file.status, 200)
    assert.match(file.headers.get('Server-Timing'), /desc="prepared"/)
    assert.equal(file.headers.get('Content-Length'), String((await readFile(join(temp, '360.mp4'))).length))
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), await readFile(join(temp, '360.mp4')))
  }
  assert.equal((await extractorCalls()).filter(call => call.startsWith('download')).length, 1)

  // A failed preparation reports the same error and message as a direct download.
  const oversized = await (await inspect(request, 'https://www.youtube.com/watch?v=defghijklmn')).json()
  await (await prepare(oversized.qualities[0].id)).body.cancel()
  let failed
  for (let attempt = 0; attempt < 50; attempt++) {
    failed = await progress(oversized.qualities[0].id)
    if (failed.status !== 200) break
    await failed.body.cancel()
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(failed.status, 422)
  assert.match(failed.headers.get('Server-Timing'), /desc="file-too-large"/)
  assert.equal((await failed.json()).data.code, 'NO_FORMAT')

  // Unknown jobs and malformed IDs read as expired. The container refuses job IDs that are not ticket IDs.
  assert.equal((await progress('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).status, 410)
  assert.equal((await prepare('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).status, 410)
  assert.equal((await fetch(`${origin}/jobs/..%2F..%2Fetc`)).status, 404)

  // A fetched file keeps its slot briefly for retries, so one more job fills the two download slots.
  // Inspections still run while the slots are full.
  const ticket = { url: 'https://www.youtube.com/watch?v=fghijklmnop', selection: '134+140', audioRequired: true, resolution: null }
  const job = (jobId, body = ticket) => fetch(`${origin}/jobs/${jobId}`, { method: 'POST', body: JSON.stringify(body) })
  assert.equal((await job('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb')).status, 202)
  const busy = await job('dddddddd-dddd-dddd-dddd-dddddddddddd')
  assert.equal(busy.status, 429)
  assert.equal(busy.headers.get('X-Downloader-Error'), 'BUSY')
  assert.equal((await inspect(request, 'https://www.youtube.com/watch?v=abcdefghijk')).status, 200)
  assert.equal((await job('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', { ...ticket, selection: 'bad format' })).status, 422)
})

test('real authorized video link through the production Worker and extractor adapter', {
  timeout: 220_000, skip: !process.env.DOWNLOADER_TEST_URL
}, async t => {
  const { request, temp } = await setup(t, true)
  const result = await inspect(request, process.env.DOWNLOADER_TEST_URL)
  assert.equal(result.status, 200, await result.clone().text())
  const video = await result.json()
  assert.ok(video.qualities.length > 0)
  const file = await request(`/api/downloads/${video.qualities[0].id}`)
  assert.equal(file.status, 200, file.status === 200 ? undefined : await file.clone().text())
  assert.equal(file.headers.get('Content-Type'), 'video/mp4')
  const path = join(temp, 'result.mp4')
  await writeFile(path, Buffer.from(await file.arrayBuffer()))
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', path, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'])
  console.log(file.headers.get('Content-Disposition'))
  console.log(file.headers.get('Server-Timing') ?? 'Used container fallback')
})
