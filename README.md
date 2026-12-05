# Downloader

A mobile-first Nuxt app that checks public Facebook videos and Reels, YouTube videos and Shorts, and TikTok videos. It shows the compatible MP4 qualities available from the source, up to two hours and 1.5 GiB per file. Nitro runs on Cloudflare Workers. A small TypeScript adapter runs yt-dlp and the native media tools in a Docker container on a VPS, reached privately through Workers VPC.

## Check the project

Use Node.js 24 and npm.

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run test:runtime
```

`npm run dev` is useful for UI development. For local Worker integration, build Nuxt and run `npm run test:runtime`, which runs the production Worker and Durable Object in workerd against a local extractor. See the [deployment guide](docs/cloudflare-beta.md), [VPS setup](docs/vps-extractor.md), [architecture](docs/architecture.md), and [release checks](docs/release-checks.md) for deployment and verification.
