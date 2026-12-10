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

export function parseObjectKey(pathname) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const key = decoded.replace(/^\/+/, "")
  if (!key || key.endsWith("/") || key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null
  }
  return key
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
  const parsedPlugin = parsePluginZipPath(url.pathname)
  const objectKey = parsedPlugin ? parsedPlugin.objectKey : parseObjectKey(url.pathname)
  if (!objectKey) {
    return new Response("Not Found", { status: 404, headers: CORS_HEADERS })
  }

  if (!env?.PLUGINS_BUCKET) {
    return new Response("R2 bucket not configured", { status: 503, headers: CORS_HEADERS })
  }

  const object =
    request.method === "HEAD"
      ? await env.PLUGINS_BUCKET.head(objectKey)
      : await env.PLUGINS_BUCKET.get(objectKey, {
          onlyIf: request.headers,
          range: request.headers,
        })

  if (!object) {
    return new Response("Not Found", { status: 404, headers: CORS_HEADERS })
  }

  const headers = new Headers(CORS_HEADERS)
  if (typeof object.writeHttpMetadata === "function") {
    object.writeHttpMetadata(headers)
  }
  if (!headers.has("Content-Type")) {
    headers.set(
      "Content-Type",
      object.httpMetadata?.contentType ||
        (parsedPlugin ? "application/zip" : "application/octet-stream")
    )
  }
  if (parsedPlugin) {
    headers.set("Cache-Control", "public, max-age=31536000, immutable")
  } else if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "public, max-age=3600")
  }
  if (object.httpEtag) {
    headers.set("ETag", object.httpEtag)
  }
  const rangeHeader = request.headers.get("Range")
  const r2Range =
    rangeHeader && object.range && typeof object.range.offset === "number" && typeof object.range.length === "number"
      ? object.range
      : null

  if (r2Range && typeof object.size === "number") {
    headers.set(
      "Content-Range",
      `bytes ${r2Range.offset}-${r2Range.offset + r2Range.length - 1}/${object.size}`
    )
    headers.set("Content-Length", String(r2Range.length))
  } else if (typeof object.size === "number") {
    headers.set("Content-Length", String(object.size))
  }
  headers.set("Accept-Ranges", "bytes")

  // R2 returns an object without `body` when `onlyIf` fails (e.g. matching If-None-Match).
  if (request.method === "GET" && !("body" in object)) {
    return new Response(null, { status: 304, headers })
  }

  if (parsedPlugin && request.method === "GET" && !isContinuationRangeRequest(request)) {
    const task = recordDownload(env, request, parsedPlugin, now).catch((err) => {
      console.error("[orahako-plugin-cdn] telemetry error:", err)
    })
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task)
    } else {
      await task
    }
  }

  return new Response(request.method === "HEAD" ? null : object.body, {
    status: r2Range ? 206 : 200,
    headers,
  })
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx)
  },
}
