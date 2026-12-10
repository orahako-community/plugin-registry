const PLUGIN_ZIP_PATH =
  /^\/plugins\/([a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*)\/([0-9]+\.[0-9]+\.[0-9]+)\.zip$/

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "If-None-Match, Range",
}

/**
 * Parse `/plugins/<pluginId>/<semver>.zip` into its R2 key and metadata.
 * Returns `null` for any other path so probes never hit R2 or Analytics Engine.
 */
export function parsePluginZipPath(pathname) {
  const match = PLUGIN_ZIP_PATH.exec(pathname)
  if (!match) return null
  const [, pluginId, version] = match
  return {
    pluginId,
    version,
    objectKey: `plugins/${pluginId}/${version}.zip`,
  }
}

/**
 * Compute a short, privacy-preserving daily client hash (`16` hex chars).
 * Rotating by UTC day bucket prevents cross-day tracking while allowing
 * per-day deduplication in Analytics Engine SQL queries.
 */
export async function dailyClientHash({ dayBucket, salt, ip, userAgent }) {
  const input = `${dayBucket}|${salt}|${ip}|${userAgent}`
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  const view = new Uint8Array(digest)
  let hex = ""
  for (let i = 0; i < 8; i += 1) {
    hex += view[i].toString(16).padStart(2, "0")
  }
  return hex
}

function isContinuationRangeRequest(request) {
  const range = request.headers.get("Range")
  if (!range) return false
  // Only count full downloads or initial byte-0 requests, not resume chunks.
  return !/^bytes=0-/i.test(range.trim())
}

async function recordDownload(env, request, parsed, now = new Date()) {
  if (!env?.PLUGIN_DOWNLOADS || typeof env.PLUGIN_DOWNLOADS.writeDataPoint !== "function") {
    return
  }
  const dayBucket = now.toISOString().slice(0, 10)
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown"
  const userAgent = request.headers.get("User-Agent") || "unknown"
  const salt = typeof env.HASH_SALT === "string" ? env.HASH_SALT : ""
  const clientHash = await dailyClientHash({ dayBucket, salt, ip, userAgent })

  env.PLUGIN_DOWNLOADS.writeDataPoint({
    indexes: [parsed.pluginId],
    blobs: [parsed.pluginId, parsed.version, dayBucket, clientHash],
    doubles: [1],
  })
}

export async function handleRequest(request, env, ctx, now = new Date()) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...CORS_HEADERS, Allow: "GET, HEAD, OPTIONS" },
    })
  }

  const url = new URL(request.url)
  const parsed = parsePluginZipPath(url.pathname)
  if (!parsed) {
    return new Response("Not Found", { status: 404, headers: CORS_HEADERS })
  }

  if (!env?.PLUGINS_BUCKET) {
    return new Response("R2 bucket not configured", { status: 503, headers: CORS_HEADERS })
  }

  const object =
    request.method === "HEAD"
      ? await env.PLUGINS_BUCKET.head(parsed.objectKey)
      : await env.PLUGINS_BUCKET.get(parsed.objectKey, {
          onlyIf: request.headers,
        })

  if (!object) {
    return new Response("Not Found", { status: 404, headers: CORS_HEADERS })
  }

  const headers = new Headers(CORS_HEADERS)
  headers.set("Content-Type", object.httpMetadata?.contentType || "application/zip")
  headers.set("Cache-Control", "public, max-age=31536000, immutable")
  if (object.httpEtag) {
    headers.set("ETag", object.httpEtag)
  }
  if (typeof object.size === "number") {
    headers.set("Content-Length", String(object.size))
  }

  // R2 returns an object without `body` when `onlyIf` fails (e.g. matching If-None-Match).
  if (request.method === "GET" && !("body" in object)) {
    return new Response(null, { status: 304, headers })
  }

  if (request.method === "GET" && !isContinuationRangeRequest(request)) {
    const task = recordDownload(env, request, parsed, now).catch((err) => {
      console.error("[orahako-plugin-cdn] telemetry error:", err)
    })
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task)
    } else {
      await task
    }
  }

  return new Response(request.method === "HEAD" ? null : object.body, {
    status: 200,
    headers,
  })
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx)
  },
}
