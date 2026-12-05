# Run the extractor on the VPS

The extractor (`container/`, built by the `Dockerfile`) runs on one OVHcloud VPS-1 in Europe. `cloudflared` connects the VPS to Cloudflare. The Worker reaches the extractor through a Workers VPC service, so the VPS needs no inbound ports and no public hostname. See [the decision record](decisions/0001-run-extractor-on-vps.md) for why.

```text
Visitor → Worker (downloader.angder.app) → Workers VPC service → Cloudflare Tunnel → cloudflared → extractor:3000
                                                                                              ↓ egress-proxy.ts allowlist
                                                                                     YouTube / TikTok / Facebook
```

Dashboard menu names change often. If a name below differs, search the Cloudflare or OVHcloud docs for the step.

## 1. Create the server

1. Order **VPS-1** from OVHcloud in a European region, such as Gravelines, Strasbourg, or Frankfurt, with **Ubuntu 24.04**. Before paying, confirm on the order page that European traffic is unmetered.
2. Add your SSH public key during the order.
3. Log in as the default user and update the system:

```bash
sudo apt-get update && sudo apt-get -y full-upgrade && sudo apt-get -y install unattended-upgrades git ufw
```

4. Allow only SSH inbound. Outbound stays open, because the extractor needs HTTPS (TCP 443) and `cloudflared` needs QUIC (UDP 7844).

```bash
sudo ufw default deny incoming && sudo ufw default allow outgoing && sudo ufw allow OpenSSH && sudo ufw --force enable
```

5. In `/etc/ssh/sshd_config`, set `PasswordAuthentication no`, then run `sudo systemctl restart ssh`. Keep your current session open until a new SSH login works.

Docker can bypass `ufw` for published ports. `compose.yaml` publishes none, so keep it that way.

## 2. Install Docker

Install Docker Engine and the Compose plugin from Docker's official repository, following [Docker's Ubuntu guide](https://docs.docker.com/engine/install/ubuntu/). Then add your user to the `docker` group, log out and back in, and check:

```bash
docker compose version
```

## 3. Create the tunnel

1. In the Cloudflare dashboard for the account that runs `downloader-beta`, open **Zero Trust → Networks → Tunnels** and create a **Cloudflared** tunnel named `downloader-extractor`.
2. Copy the tunnel token from the install command that Cloudflare shows. You don't need a public hostname or a route.

## 4. Start the extractor

```bash
sudo mkdir -p /opt/downloader && sudo chown "$USER" /opt/downloader && git clone https://github.com/kimsourly1912/downloader.git /opt/downloader
```

Create `/opt/downloader/.env` with one line, `TUNNEL_TOKEN=<token from step 3>`. Git ignores this file. Restrict it:

```bash
chmod 600 /opt/downloader/.env
```

```bash
cd /opt/downloader && docker compose up -d --build
```

Check that both services are running and the tunnel shows **Healthy** in the dashboard:

```bash
docker compose ps && docker compose logs --tail 20 tunnel
```

## 5. Test real links on the VPS

Before connecting the Worker, check that YouTube, TikTok, and Facebook accept the VPS address. This runs each link through the running extractor exactly as the Worker would, through the egress allowlist, and downloads the smallest quality:

```bash
docker compose exec extractor node container/check-link.ts '<video link>'
```

A passing link prints `inspect ok` and `download ok`. A failure prints the same code and diagnostic the app would show, for example `UPSTREAM_RESTRICTED (bot-check)` when YouTube blocks the server. The output never includes the link, so you can share it.

Run it for a regular YouTube video, a YouTube Short, a TikTok video, and a Facebook video or Reel. Repeat a few times over a day, because blocks often start only after repeated requests. Add `--largest` once per platform to time the biggest quality, close to the 1.5 GiB limit if you can, and note the Mbps it reports.

Don't continue to the next steps until YouTube passes. If it's blocked, stop and decide on a fallback (another provider or a residential proxy) first.

## 6. Create the Workers VPC service

1. Open **Workers VPC** (under Workers & Pages) and create a VPC service of type **HTTP**.
2. Choose the `downloader-extractor` tunnel.
3. Set the host to `extractor` and the HTTP port to `3000`. `cloudflared` resolves `extractor` through the Compose network.
4. Copy the service ID.

Creating the service needs the **Connectivity Directory Admin** role. The deploy credential needs **Connectivity Directory Bind**.

## 7. Deploy the Worker

Set the repository Actions variable `EXTRACTOR_VPC_SERVICE_ID` to the service ID, then run **Deploy Downloader** from `main`. See the [deployment guide](cloudflare-beta.md). The first deploy also renames the Durable Object from `DownloaderContainer` to `DownloaderState`, keeping its stored tickets.

Then run the hosted checks in [release checks](release-checks.md). Run the real-link checks for YouTube, TikTok, and Facebook before announcing the change, because the VPS address hasn't been tested with those platforms yet.

## 8. Remove the old container

After a week of stable running, delete the old `downloader-beta` container application in **Workers & Pages → Containers**. Until then, a rollback can still use it. See the rollback note in [the decision record](decisions/0001-run-extractor-on-vps.md#consequences). Also check the second Cloudflare account for old `downloader` and `downloader-beta` Workers that may still run containers.

## Update the extractor

Update the VPS before deploying a Worker change that depends on the new extractor. Rebuilding restarts the extractor and stops jobs that are still preparing, so update when traffic is low.

```bash
cd /opt/downloader && git pull --ff-only && docker compose up -d --build && docker image prune -f
```

To update yt-dlp, change the pinned version and checksums in the `Dockerfile` through a pull request, then run the update above.

## Watch the server

| Check | Command or place |
| --- | --- |
| Extractor errors and job times | `docker compose logs --since 1h extractor`. Lines name the error code and diagnostic, never the link. |
| Disk | `df -h /`. Four jobs at the 1.5 GiB limit need about 12 GiB. |
| Tunnel health | Zero Trust → Networks → Tunnels |
| Monthly traffic | OVHcloud control panel |
| Platform blocks | The Analytics Engine query in the [deployment guide](cloudflare-beta.md#measure-platform-blocks) |

When the VPS is unreachable, inspections and YouTube or TikTok downloads fail with `UPSTREAM_ERROR` ("We couldn't load this video right now"). Facebook downloads that stream straight from its CDN keep working.
