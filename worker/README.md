# Orahako Plugin CDN Worker

Lightweight Cloudflare Worker placed in front of `orahako-cdn.uwen.me/plugins/*`
to serve immutable plugin ZIP archives directly from R2 while recording
privacy-preserving, per-day deduplicated download metrics into Cloudflare
Workers Analytics Engine.

## Setup

1. Verify `bucket_name` and `zone_name` in `wrangler.toml` match your Cloudflare
   R2 bucket and custom domain zone.
2. Set a random daily-hash salt secret:
   ```bash
   cd worker
   npx wrangler secret put HASH_SALT
   ```
3. Deploy the worker:
   ```bash
   npx wrangler deploy
   ```
4. Configure GitHub Actions secrets in `orahako-community/plugin-registry` so
   `.github/workflows/sync-stats.yml` can aggregate stats daily and publish to
   EdgeOne KV (`/api/plugins/stats`):
   - `CF_ACCOUNT_ID`: Cloudflare Account ID
   - `CF_API_TOKEN`: API Token with **Account Analytics Read** permission
   - `REGISTRY_TOKEN`: existing EdgeOne KV sync token (shared with `sync-index.mjs`)
   - `REGISTRY_STATS_URL` (optional): defaults to `https://orahako.welain.com/api/plugins/stats`
