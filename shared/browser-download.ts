import { resolveVideoLink } from './extraction.ts'

// The browser download page hands the download to loader.to's embeddable button, so our servers carry no media.
// loader.to serves the button for framing from this host. Its main site refuses to be framed.
const buttonEndpoint = 'https://p.savenow.to/api/button/'
/** The button's background, without `#`. Matches the app's green. */
const buttonColor = '234f3b'

/** The formats the button accepts. The service picks the video's own quality closest to the one requested. */
export const browserDownloadFormats = [
  { id: '1080', label: '1080p', detail: 'MP4 video' },
  { id: '720', label: '720p', detail: 'MP4 video' },
  { id: '480', label: '480p', detail: 'MP4 video' },
  { id: '360', label: '360p', detail: 'MP4 video' },
  { id: 'mp3', label: 'MP3', detail: 'Audio only' }
] as const

export type BrowserDownloadFormat = typeof browserDownloadFormats[number]['id']

export interface BrowserVideo {
  id: string
  /** The normalized watch URL. Only this, never the visitor's raw input, goes to the download service. */
  url: string
  thumbnail: string
}

/** Accepts the same YouTube links as the main page: watch URLs, Shorts, and youtu.be shares. */
export function browserVideo(input: unknown): BrowserVideo | null {
  const link = resolveVideoLink(input)
  if (link?.platform !== 'youtube') return null
  const id = new URL(link.url).searchParams.get('v')
  if (!id) return null
  return { id, url: link.url, thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` }
}

export function browserDownloadFrameUrl(video: BrowserVideo, format: BrowserDownloadFormat): string {
  const url = new URL(buttonEndpoint)
  url.searchParams.set('url', video.url)
  url.searchParams.set('f', format)
  url.searchParams.set('color', buttonColor)
  return url.href
}

/** YouTube's oEmbed endpoint allows browser requests, so the page can show the title without calling our server. */
export function youtubeOembedUrl(video: BrowserVideo): string {
  const url = new URL('https://www.youtube.com/oembed')
  url.searchParams.set('url', video.url)
  url.searchParams.set('format', 'json')
  return url.href
}
