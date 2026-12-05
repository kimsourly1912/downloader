# 1. Run the extractor on a VPS instead of Cloudflare Containers

Status: accepted, December 2026

## Context

The Worker handles the UI, the API, tickets and rate limits. The native extractor (yt-dlp, FFmpeg, and the Node adapter in `container/`) ran in a Cloudflare Container. Containers bill by active time and by egress. Container egress costs $0.04–0.05 per GB in Asia after a 500 GB monthly allowance. Every YouTube and TikTok file leaves through the extractor.

The expected load is about 10,000 downloads a month at 0.5–1.5 GB each, which is 5–15 TB of egress. On Containers, that costs roughly $180–580 a month in egress alone. The budget is about $25 a month.

The extractor can't move into the Worker:
- YouTube and TikTok rejected Worker egress in an earlier test.
- yt-dlp needs process spawning and FFmpeg.
- Workers block the `eval` that YouTube's signature challenge requires.

Browser-side extraction is blocked by CORS. YouTube media URLs are also signed for the address that extracted them.

## Decision

Run the same extractor image on one OVHcloud VPS-1 in Europe with `compose.yaml`. The Worker reaches it through a Workers VPC service over Cloudflare Tunnel. The VPS accepts no inbound connections.

- The Durable Object no longer runs a container. It keeps tickets, rate limits and the inspection cache, renamed from `DownloaderContainer` to `DownloaderState`.
- Media streams from the extractor to the Worker directly, not through the Durable Object.
- The file limit rises from 512 MiB to 1.5 GiB, with matching deadlines: 40 minutes to prepare a file and 60 minutes per transfer.
- Download slots rise from two to four, which the VPS disk allows.

## Alternatives

| Option | Why not |
| --- | --- |
| Keep Cloudflare Containers | Egress cost is about 10–20 times the budget at the expected volume. |
| Worker only | Works for Facebook only. YouTube and TikTok block Worker egress, and yt-dlp can't run there. |
| Extraction in the browser | CORS blocks it. A browser extension or desktop app would be a different product. |
| VPS in Singapore, closer to users in Cambodia | Singapore plans include 0.5–2 TB and charge for more, or cut speed to 10 Mbps. 5–15 TB doesn't fit the budget. |
| Public hostname protected by Cloudflare Access | It works, but it needs a public DNS name, an Access application, and a service token to rotate. Workers VPC needs none of these. |

## Consequences

- **Fixed cost.** About $5 a month for the VPS with unmetered traffic, plus the $5 Workers Paid plan.
- **Server upkeep.** OS updates, Docker updates and disk monitoring are now ours. [VPS setup](../vps-extractor.md) covers them.
- **One server.** If the VPS is down, inspection and YouTube or TikTok downloads fail with `UPSTREAM_ERROR` until it recovers. Facebook direct CDN downloads keep working.
- **Workers VPC is in beta.** It's free during the beta. Its pricing and throughput limits at 5–15 TB a month need checking before general availability.
- **Unverified IP reputation.** Whether YouTube and TikTok accept the VPS address isn't verified yet. The release checks must run on the VPS before launch. If they fail, a residential proxy or another provider is the fallback.
- **Longer path.** Users in Cambodia reach a European server through Cloudflare. Expect about 0.2–0.3 s more per inspection. Download speed must be measured.
- **Rollback.** A plain revert won't deploy, because Cloudflare needs a tombstone for the removed `DownloaderState` class. A rollback must restore the container configuration and rename `DownloaderState` back to `DownloaderContainer` with a `renamed` export. Keep the old container application for a week before deleting it, so that path stays open.
