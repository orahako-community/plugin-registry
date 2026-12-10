export const STATS_SCHEMA_VERSION = 1

const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const DATASET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/**
 * Return the previous UTC day string (`YYYY-MM-DD`) relative to `now`.
 */
export function yesterdayUtcDay(now = new Date()) {
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1))
  return prev.toISOString().slice(0, 10)
}

/**
 * Return today's UTC day string (`YYYY-MM-DD`).
 */
export function todayUtcDay(now = new Date()) {
  return now.toISOString().slice(0, 10)
}

/**
 * Build Analytics Engine SQL queries for 7d, 30d, and newly completed UTC days.
 */
export function buildAnalyticsQueries({
  dataset = "orahako_plugin_downloads",
  lastCompletedDay,
  now = new Date(),
}) {
  if (!DATASET_NAME_PATTERN.test(dataset)) {
    throw new Error(`Invalid Analytics Engine dataset name: ${dataset}`)
  }
  const today = todayUtcDay(now)
  const yesterday = yesterdayUtcDay(now)

  // blob1 = pluginId, blob3 = YYYY-MM-DD UTC day bucket, blob4 = daily salted client hash
  const query7d = `
    SELECT blob1 AS plugin_id, COUNT(DISTINCT concat(blob3, ':', blob4)) AS downloads
    FROM ${dataset}
    WHERE timestamp >= NOW() - INTERVAL '7' DAY
    GROUP BY plugin_id
  `.trim()

  const query30d = `
    SELECT blob1 AS plugin_id, COUNT(DISTINCT concat(blob3, ':', blob4)) AS downloads
    FROM ${dataset}
    WHERE timestamp >= NOW() - INTERVAL '30' DAY
    GROUP BY plugin_id
  `.trim()

  // Only count completed UTC days after `lastCompletedDay` and strictly before `today`
  // so repeated runs on the same day are 100% idempotent and never double-count.
  let queryCompletedDelta = null
  if (!lastCompletedDay) {
    queryCompletedDelta = `
      SELECT blob1 AS plugin_id, COUNT(DISTINCT concat(blob3, ':', blob4)) AS downloads
      FROM ${dataset}
      WHERE blob3 < '${today}'
      GROUP BY plugin_id
    `.trim()
  } else if (ISO_DAY_PATTERN.test(lastCompletedDay) && lastCompletedDay < yesterday) {
    queryCompletedDelta = `
      SELECT blob1 AS plugin_id, COUNT(DISTINCT concat(blob3, ':', blob4)) AS downloads
      FROM ${dataset}
      WHERE blob3 > '${lastCompletedDay}' AND blob3 < '${today}'
      GROUP BY plugin_id
    `.trim()
  }

  return {
    today,
    yesterday,
    query7d,
    query30d,
    queryCompletedDelta,
  }
}

/**
 * Parse Analytics Engine JSON query output into a `Map<pluginId, count>`.
 */
export function parseAnalyticsRows(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : []
  const map = new Map()
  for (const row of rows) {
    const id = typeof row?.plugin_id === "string" ? row.plugin_id.trim() : ""
    const count = Number(row?.downloads ?? 0)
    if (!id || !Number.isFinite(count) || count < 0) continue
    map.set(id, Math.trunc(count))
  }
  return map
}

/**
 * Merge previous published stats with fresh Analytics Engine windows into the
 * next public `MarketplaceStatsIndex` payload.
 *
 * - Keeps cumulative `downloadsTotal` monotonic across Analytics Engine's 90-day
 *   retention window by rolling newly completed UTC days onto the previous total.
 * - Ensures `downloadsTotal >= downloads30d >= downloads7d` so brand-new plugins
 *   show Day-1 downloads immediately before their first completed UTC day.
 */
export function mergeDownloadStats({
  previous,
  completedDelta,
  downloads7d,
  downloads30d,
  knownPluginIds,
  now = new Date(),
}) {
  const yesterday = yesterdayUtcDay(now)
  const prevPlugins =
    previous && typeof previous === "object" && previous.plugins && typeof previous.plugins === "object"
      ? previous.plugins
      : {}

  const allIds = new Set(knownPluginIds ?? [])
  for (const id of Object.keys(prevPlugins)) allIds.add(id)
  for (const id of completedDelta.keys()) allIds.add(id)
  for (const id of downloads7d.keys()) allIds.add(id)
  for (const id of downloads30d.keys()) allIds.add(id)

  const sortedIds = [...allIds].sort()
  const plugins = {}
  for (const id of sortedIds) {
    const prevEntry = prevPlugins[id]
    const prevTotal = isNonNegativeInt(prevEntry?.downloadsTotal) ? prevEntry.downloadsTotal : 0
    const delta = completedDelta.get(id) ?? 0
    const d7 = downloads7d.get(id) ?? 0
    const d30 = Math.max(d7, downloads30d.get(id) ?? 0)
    const total = Math.max(prevTotal + delta, d30)

    if (total === 0 && d7 === 0 && d30 === 0) continue
    plugins[id] = {
      downloadsTotal: total,
      downloads7d: d7,
      downloads30d: d30,
    }
  }

  return {
    schemaVersion: STATS_SCHEMA_VERSION,
    updatedAt: now.toISOString(),
    lastCompletedDay:
      previous?.lastCompletedDay && previous.lastCompletedDay > yesterday
        ? previous.lastCompletedDay
        : yesterday,
    plugins,
  }
}
