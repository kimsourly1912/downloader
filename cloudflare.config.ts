import { bindings, defineConfig, exports } from 'cf/config'

const workerName = 'downloader-beta'
// The Workers VPC service that reaches the extractor on the VPS through Cloudflare Tunnel. See docs/vps-extractor.md.
// Builds without it, such as pull request checks, use a placeholder. The deploy workflow refuses to deploy without it.
const extractorServiceId = process.env.EXTRACTOR_VPC_SERVICE_ID || '00000000-0000-0000-0000-000000000000'

export default defineConfig({
  worker: {
    name: workerName,
    entrypoint: './cloudflare/worker.ts',
    compatibilityDate: '2026-11-23',
    compatibilityFlags: ['nodejs_compat'],
    domains: ['downloader.angder.app'],
    workersDev: false,
    previewUrls: false,
    assets: { runWorkerFirst: true },
    exports: {
      DownloaderState: exports.durableObject({ storage: 'sqlite' }),
      // The class was container-backed before the extractor moved to a VPS. Renaming keeps its stored tickets.
      DownloaderContainer: exports.durableObject({ state: 'renamed', renamedTo: 'DownloaderState' })
    },
    env: {
      DOWNLOADER: bindings.durableObject({ worker: workerName, exportName: 'DownloaderState' }),
      EXTRACTOR: bindings.vpcService({ id: extractorServiceId }),
      ASSETS: bindings.assets(),
      // One data point per inspection or download outcome, to measure platform blocks such as YouTube's bot check.
      EXTRACTIONS: bindings.analyticsEngineDataset({ name: 'downloader_extractions' })
    }
  }
})
