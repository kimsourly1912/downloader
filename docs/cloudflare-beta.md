# Deploy Downloader on Cloudflare

Nuxt and Nitro run as a public Worker. The native extractor runs on a VPS, and the Worker reaches it privately through a Workers VPC service over Cloudflare Tunnel. Set up the VPS first with [VPS setup](vps-extractor.md). The app streams bounded MP4 files without an R2 bucket.

The public app uses `downloader.angder.app`. Cloudflare creates its DNS record and certificate when the Worker domain is attached.

## Deployment prerequisites

- Workers Paid on the account that manages the `angder.app` zone.
- Workers Scripts Write for the deployment credential, with access to the domain's zone, and permission to bind Workers VPC services (the **Connectivity Directory Bind** role).
- The Workers VPC service ID for the extractor, from [VPS setup](vps-extractor.md).
- Node.js 24 for local deploys. The Worker build no longer needs Docker. GitHub Actions provides Node.js for the repository deployment workflow.

## GitHub Actions or local deployment

For GitHub Actions, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as repository Actions secrets, and the VPC service ID as the repository Actions variable `EXTRACTOR_VPC_SERVICE_ID`. The deployment stops when the variable is missing. Start **Deploy Downloader** from `main`. Changes to the deployment workflow, Cloudflare configuration, or media API routes on `main` also start a deploy. The deployment checks that the homepage responds without credentials and the API rejects unsupported links.

For a local deployment, run these commands from the repository root. Authenticate with Cloudflare using the browser flow.

```powershell
npm ci
npx cf auth login
$env:EXTRACTOR_VPC_SERVICE_ID = '<vpc-service-id>'
npm run build:cloudflare
npm run deploy:cloudflare
```

## Verify a download

Open `downloader.angder.app` in a fresh browser session, then download the known Reel and a regular public video from the deployed app. [Release checks](release-checks.md) records the remaining hosted checks.

## Measure platform blocks

The Worker writes one Workers Analytics Engine data point to the `downloader_extractions` dataset for each inspection or download whose link resolved. It records the platform, the operation, the public outcome, the internal diagnostic such as `bot-check` or `client-fallback`, cache and container state, and timings. It never records the link, title, or visitor address. Workers Paid includes 10 million data points a month, and Analytics Engine keeps them for three months.

| Column | Value |
| --- | --- |
| `blob1` | Platform |
| `blob2` | `inspect` or `download` |
| `blob3` | `ok` or the public error code |
| `blob4` | Diagnostic, or empty |
| `blob5` | Inspection cache: `hit`, `miss`, or `shared` |
| `blob6` | Container: `warm` or `cold`. Empty since the extractor moved to a VPS, which has no cold starts. |
| `double1`, `double2` | Extractor and container milliseconds, or `-1` when unknown |

Query it with an API token that has **Account Analytics Read**. Use `SUM(_sample_interval)` rather than `COUNT()`, because Analytics Engine may sample.

```sh
curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CLOUDFLARE_ANALYTICS_TOKEN" \
  --data "SELECT toStartOfDay(timestamp) AS day, blob2 AS operation, blob3 AS outcome, blob4 AS diagnostic,
    SUM(_sample_interval) AS attempts
  FROM downloader_extractions
  WHERE blob1 = 'youtube' AND timestamp > NOW() - INTERVAL '7' DAY
  GROUP BY day, operation, outcome, diagnostic
  ORDER BY day, attempts DESC"
```

The YouTube bot check rate is the `bot-check` attempts divided by all YouTube inspections with cache `miss`. Successful inspections with `client-fallback` mean the fast visionOS client failed and the default clients passed. A rise in those is an early sign of more blocking.
