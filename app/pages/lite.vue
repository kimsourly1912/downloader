<script setup lang="ts">
import { browserDownloadFormats, browserDownloadFrameUrl, browserVideo, youtubeOembedUrl } from '#shared/browser-download'
import type { BrowserDownloadFormat, BrowserVideo } from '#shared/browser-download'

// This page never calls our API. The browser reads the title from YouTube and the download runs on loader.to, so a
// download here costs our servers nothing. The main page keeps our own extractor and its exact quality list.
useHead({ title: 'Downloader Lite | YouTube in your browser' })

interface VideoDetails {
  title: string
  author: string | null
}

const link = ref('')
const field = ref<HTMLInputElement>()
const video = ref<BrowserVideo>()
const details = ref<VideoDetails>()
const loading = ref(false)
const error = ref('')
const status = ref('')
const thumbnailFailed = ref(false)
const selected = ref<typeof browserDownloadFormats[number]>()
const frameLoaded = ref(false)
let lookup: AbortController | undefined

const modalOpen = computed({
  get: () => !!selected.value,
  set: (open) => { if (!open) selected.value = undefined }
})
const frameUrl = computed(() => video.value && selected.value ? browserDownloadFrameUrl(video.value, selected.value.id) : '')

watch(link, () => {
  lookup?.abort()
  video.value = undefined
  details.value = undefined
  error.value = ''
  status.value = ''
})

onBeforeUnmount(() => lookup?.abort())

async function pasteLink() {
  field.value?.focus()
  try {
    const text = await navigator.clipboard.readText()
    if (text.trim()) link.value = text.trim()
  } catch {
    status.value = 'Paste your copied link into the field.'
  }
}

async function check() {
  const found = browserVideo(link.value.trim())
  if (!found) {
    error.value = 'Paste a YouTube video or Shorts link.'
    field.value?.focus()
    return
  }
  lookup?.abort()
  const current = new AbortController()
  lookup = current
  loading.value = true
  error.value = ''
  thumbnailFailed.value = false
  details.value = undefined
  try {
    const result = await $fetch<{ title?: unknown, author_name?: unknown }>(youtubeOembedUrl(found), { signal: current.signal })
    if (current.signal.aborted) return
    details.value = {
      title: typeof result.title === 'string' && result.title ? result.title : 'YouTube video',
      author: typeof result.author_name === 'string' ? result.author_name : null
    }
    video.value = found
  } catch {
    // YouTube answers 401 or 404 for private, removed, and embed-blocked videos, which the download service can't fetch either.
    if (!current.signal.aborted) error.value = 'We couldn’t find this video. Check that it’s public and try again.'
  } finally {
    if (lookup === current) loading.value = false
  }
}

function openDownload(format: BrowserDownloadFormat) {
  frameLoaded.value = false
  selected.value = browserDownloadFormats.find(item => item.id === format)
}
</script>

<template>
  <header class="site-header">
    <div class="site-header-inner">
      <a href="/" class="brand" aria-label="Downloader home">
        <span class="brand-mark"><UIcon name="i-lucide-arrow-down-to-line" aria-hidden="true" /></span>
        Downloader
      </a>
      <NuxtLink to="/" class="platform header-link">All platforms</NuxtLink>
    </div>
  </header>

  <main class="workspace">
    <section class="form-panel" aria-labelledby="page-title">
      <h1 id="page-title">YouTube Lite.</h1>
      <p class="intro">Paste a YouTube link and download it straight to your browser.</p>

      <form class="link-form" @submit.prevent="check">
        <label for="video-link">YouTube link</label>
        <div class="link-entry">
          <UIcon class="input-icon" name="i-lucide-link" aria-hidden="true" />
          <input
            id="video-link" ref="field" v-model="link" type="text" inputmode="url"
            autocomplete="off" autocapitalize="off" :spellcheck="false" maxlength="2048"
            placeholder="Paste your YouTube link here" aria-describedby="link-help"
          >
          <UButton type="button" variant="ghost" color="neutral" size="sm" class="paste-button" @click="pasteLink">
            Paste
          </UButton>
        </div>
        <UButton type="submit" :loading="loading" class="check-button">
          {{ loading ? 'Checking link…' : 'Check video' }}
          <UIcon v-if="!loading" name="i-lucide-arrow-right" aria-hidden="true" />
        </UButton>
        <p id="link-help" class="help-text">Works with YouTube videos and Shorts. Downloads are provided by loader.to.</p>
      </form>

      <div v-if="error" role="alert" class="notice error-notice">
        <UIcon name="i-lucide-circle-alert" aria-hidden="true" /><span>{{ error }}</span>
      </div>
      <p v-if="status" role="status" class="notice status-notice">{{ status }}</p>
    </section>

    <section class="result-panel" aria-labelledby="result-title" :aria-busy="loading">
      <div class="result-header">
        <UIcon name="i-lucide-film" aria-hidden="true" />
        <h2 id="result-title">Download options</h2>
      </div>
      <div v-if="video && details" class="result-content">
        <div class="video-summary">
          <img
            v-if="!thumbnailFailed" :src="video.thumbnail" alt=""
            referrerpolicy="no-referrer" @error="thumbnailFailed = true"
          >
          <span v-else class="video-placeholder"><UIcon name="i-lucide-play" aria-hidden="true" /></span>
          <div>
            <h3>{{ details.title }}</h3>
            <p>YouTube<span v-if="details.author"> · {{ details.author }}</span></p>
          </div>
        </div>
        <ul class="quality-list" aria-label="Download formats">
          <li v-for="format in browserDownloadFormats" :key="format.id" class="quality-row">
            <div>
              <strong>{{ format.label }}</strong>
              <p>{{ format.detail }}</p>
            </div>
            <UButton
              type="button" variant="outline" color="neutral" class="download-button"
              :aria-label="`Download ${format.label}`" @click="openDownload(format.id)"
            >
              <UIcon name="i-lucide-download" aria-hidden="true" />
              Download
            </UButton>
          </li>
        </ul>
        <p class="lite-note">
          If a video doesn’t have the quality you choose, you get the closest one it has.
        </p>
      </div>
      <div v-else class="empty-result" role="status">
        <div class="empty-icon" :class="{ 'empty-icon-checking': loading }">
          <UIcon :name="loading ? 'i-lucide-loader-circle' : 'i-lucide-download'" aria-hidden="true" />
        </div>
        <p>{{ loading ? 'Checking the video…' : 'Your video will appear here' }}</p>
        <span>{{ loading ? 'Looking up the video on YouTube.' : 'Check a link to see its download formats.' }}</span>
      </div>
    </section>
  </main>

  <UModal
    v-model:open="modalOpen" :title="`Download ${selected?.label ?? ''}`"
    description="Press the button, wait until it says Download Now, then press it again."
  >
    <template #body>
      <div class="lite-frame">
        <p v-if="!frameLoaded" class="lite-frame-loading" role="status">
          <UIcon name="i-lucide-loader-circle" aria-hidden="true" /> Preparing your download…
        </p>
        <!-- No sandbox: the service needs scripts and downloads, and may open its own ad page. -->
        <iframe
          v-if="frameUrl" :src="frameUrl" title="Download button from loader.to"
          referrerpolicy="no-referrer" scrolling="no" @load="frameLoaded = true"
        />
      </div>
      <p class="lite-note">
        The download is provided by loader.to. It pays for downloads with ads, so each press can open an ad page in a
        new tab. Close that tab and come back here. Close this window when your download starts.
      </p>
    </template>
  </UModal>
</template>
