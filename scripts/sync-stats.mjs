import { buildIndex } from "./lib/registry.mjs"
import { reportError } from "./lib/rules.mjs"
import {
  buildAnalyticsQueries,
  mergeDownloadStats,
  parseAnalyticsRows,
} from "./lib/stats.mjs"

const DEFAULT_STATS_URL = "https://orahako.welain.com/api/plugins/stats"
const MAX_STATS_BYTES = 128 * 1024

async function queryAnalyticsEngine({ accountId, apiToken, sql }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiToken}`,
      "content-type": "text/plain;charset=utf-8",
    },
    body: sql,
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`Analytics Engine SQL failed (HTTP ${response.status}): ${text.slice(0, 500)}`)
  }
  return parseAnalyticsRows(JSON.parse(text))
}

async function fetchPreviousStats(statsUrl) {
  try {
    const response = await fetch(statsUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 404) return null
    if (!response.ok) {
      throw new Error(`GET ${statsUrl} returned HTTP ${response.status}`)
    }
    return await response.json()
  } catch (error) {
    console.warn(
      `[sync-stats] Could not load previous stats (${error instanceof Error ? error.message : String(error)}); bootstrapping from Analytics Engine.`
    )
    return null
  }
}

async function main() {
  const accountId = process.env.CF_ACCOUNT_ID?.trim()
  const apiToken = process.env.CF_API_TOKEN?.trim()
  const registryToken = process.env.REGISTRY_TOKEN?.trim()
  const statsUrl = process.env.REGISTRY_STATS_URL?.trim() || DEFAULT_STATS_URL
  const dataset = process.env.CF_ANALYTICS_DATASET?.trim() || "orahako_plugin_downloads"

  if (!accountId) throw new Error("CF_ACCOUNT_ID is required")
  if (!apiToken) throw new Error("CF_API_TOKEN is required")
  if (!registryToken) throw new Error("REGISTRY_TOKEN is required")

  const now = new Date()
  const index = buildIndex()
  const knownPluginIds = new Set(index.plugins.map((plugin) => plugin.id))

  const previous = await fetchPreviousStats(statsUrl)
  const queries = buildAnalyticsQueries({
    dataset,
    lastCompletedDay:
      typeof previous?.lastCompletedDay === "string" ? previous.lastCompletedDay : undefined,
    now,
  })

  const [downloads7d, downloads30d, completedDelta] = await Promise.all([
    queryAnalyticsEngine({ accountId, apiToken, sql: queries.query7d }),
    queryAnalyticsEngine({ accountId, apiToken, sql: queries.query30d }),
    queries.queryCompletedDelta
      ? queryAnalyticsEngine({ accountId, apiToken, sql: queries.queryCompletedDelta })
      : Promise.resolve(new Map()),
  ])

  const nextStats = mergeDownloadStats({
    previous,
    completedDelta,
    downloads7d,
    downloads30d,
    knownPluginIds,
    now,
  })

  const body = JSON.stringify(nextStats)
  const bytes = Buffer.byteLength(body)
  if (bytes > MAX_STATS_BYTES) {
    throw new Error(`Plugin stats payload is ${bytes} bytes; limit is ${MAX_STATS_BYTES}`)
  }

  const response = await fetch(statsUrl, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${registryToken}`,
      "content-type": "application/json",
    },
    body,
    signal: AbortSignal.timeout(30_000),
  })
  const responseText = await response.text()
  if (!response.ok) {
    throw new Error(`Stats sync returned HTTP ${response.status}: ${responseText.slice(0, 500)}`)
  }

  console.log(
    `Published plugin download stats: ${Object.keys(nextStats.plugins).length} plugins, ${bytes} bytes, lastCompletedDay ${nextStats.lastCompletedDay}`
  )
}

try {
  await main()
} catch (error) {
  reportError(error)
}
