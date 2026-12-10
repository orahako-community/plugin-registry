import assert from "node:assert/strict"
import test from "node:test"
import {
  buildAnalyticsQueries,
  mergeDownloadStats,
  parseAnalyticsRows,
} from "../scripts/lib/stats.mjs"
import { dailyClientHash, handleRequest, parsePluginZipPath } from "../worker/src/index.mjs"

test("parsePluginZipPath validates plugin archive routes strictly", () => {
  assert.deepEqual(parsePluginZipPath("/plugins/ysu.library-seat/1.2.3.zip"), {
    pluginId: "ysu.library-seat",
    version: "1.2.3",
    objectKey: "plugins/ysu.library-seat/1.2.3.zip",
  })

  for (const invalid of [
    "/",
    "/plugins/ysu.library-seat/1.2.3-beta.1.zip",
    "/plugins/../secret/1.0.0.zip",
    "/plugins/BadCase/1.0.0.zip",
    "/plugins/ysu.library-seat/latest.zip",
    "/other/ysu.library-seat/1.0.0.zip",
  ]) {
    assert.equal(parsePluginZipPath(invalid), null)
  }
})

test("dailyClientHash rotates across UTC days and stays deterministic within the same day", async () => {
  const day1a = await dailyClientHash({
    dayBucket: "2026-12-10",
    salt: "secret-salt",
    ip: "1.2.3.4",
    userAgent: "Orahako/0.17",
  })
  const day1b = await dailyClientHash({
    dayBucket: "2026-12-10",
    salt: "secret-salt",
    ip: "1.2.3.4",
    userAgent: "Orahako/0.17",
  })
  const day2 = await dailyClientHash({
    dayBucket: "2026-12-11",
    salt: "secret-salt",
    ip: "1.2.3.4",
    userAgent: "Orahako/0.17",
  })
  assert.equal(day1a, day1b)
  assert.equal(day1a.length, 16)
  assert.notEqual(day1a, day2)
})

test("worker serves R2 archive and records Analytics Engine datapoint only on GET 200", async () => {
  const points = []
  const waitTasks = []
  const fakeZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
  const env = {
    HASH_SALT: "test-salt",
    PLUGINS_BUCKET: {
      async head(key) {
        if (key !== "plugins/community.demo/1.0.0.zip" && key !== "releases/orahako.apk") return null
        return { size: fakeZip.byteLength, httpEtag: '"etag-1"' }
      },
      async get(key, options) {
        if (key === "releases/orahako.apk") {
          return {
            body: fakeZip,
            size: fakeZip.byteLength,
            httpEtag: '"etag-apk"',
            httpMetadata: { contentType: "application/vnd.android.package-archive" },
          }
        }
        if (key !== "plugins/community.demo/1.0.0.zip") return null
        if (options?.onlyIf?.get("If-None-Match") === '"etag-1"') {
          return { size: fakeZip.byteLength, httpEtag: '"etag-1"' }
        }
        return {
          body: fakeZip,
          size: fakeZip.byteLength,
          httpEtag: '"etag-1"',
          httpMetadata: { contentType: "application/zip" },
        }
      },
    },
    PLUGIN_DOWNLOADS: {
      writeDataPoint(point) {
        points.push(point)
      },
    },
  }
  const ctx = {
    waitUntil(promise) {
      waitTasks.push(promise)
    },
  }
  const fixedNow = new Date("2026-12-10T08:00:00Z")

  // Normal GET -> 200 + 1 datapoint
  const okRes = await handleRequest(
    new Request("https://orahako-cdn.uwen.me/plugins/community.demo/1.0.0.zip", {
      headers: { "CF-Connecting-IP": "10.0.0.1", "User-Agent": "TestAgent" },
    }),
    env,
    ctx,
    fixedNow
  )
  await Promise.all(waitTasks.splice(0))
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get("cache-control"), "public, max-age=31536000, immutable")
  assert.equal(okRes.headers.get("access-control-allow-origin"), "*")
  assert.equal(points.length, 1)
  assert.deepEqual(points[0].indexes, ["community.demo"])
  assert.equal(points[0].blobs[0], "community.demo")
  assert.equal(points[0].blobs[1], "1.0.0")
  assert.equal(points[0].blobs[2], "2026-12-10")
  assert.equal(points[0].blobs[3].length, 16)

  // Conditional 304 -> does not record
  const notModified = await handleRequest(
    new Request("https://orahako-cdn.uwen.me/plugins/community.demo/1.0.0.zip", {
      headers: { "If-None-Match": '"etag-1"' },
    }),
    env,
    ctx,
    fixedNow
  )
  assert.equal(notModified.status, 304)
  assert.equal(points.length, 1)

  // HEAD -> does not record
  const headRes = await handleRequest(
    new Request("https://orahako-cdn.uwen.me/plugins/community.demo/1.0.0.zip", {
      method: "HEAD",
    }),
    env,
    ctx,
    fixedNow
  )
  assert.equal(headRes.status, 200)
  assert.equal(points.length, 1)

  // Range continuation -> does not record
  const rangeRes = await handleRequest(
    new Request("https://orahako-cdn.uwen.me/plugins/community.demo/1.0.0.zip", {
      headers: { Range: "bytes=1024-2047" },
    }),
    env,
    ctx,
    fixedNow
  )
  assert.equal(rangeRes.status, 200)
  assert.equal(points.length, 1)

  // Non-plugin R2 assets (e.g. APK/OTA releases) pass through without recording plugin telemetry.
  const apkRes = await handleRequest(
    new Request("https://orahako-cdn.uwen.me/releases/orahako.apk"),
    env,
    ctx,
    fixedNow
  )
  assert.equal(apkRes.status, 200)
  assert.equal(apkRes.headers.get("content-type"), "application/vnd.android.package-archive")
  assert.equal(points.length, 1)

  // 404 -> does not record
  const missing = await handleRequest(
    new Request("https://orahako-cdn.uwen.me/plugins/community.missing/1.0.0.zip"),
    env,
    ctx,
    fixedNow
  )
  assert.equal(missing.status, 404)
  assert.equal(points.length, 1)
})

test("buildAnalyticsQueries and mergeDownloadStats roll over daily totals idempotently", () => {
  const day10 = new Date("2026-12-10T00:15:00Z")
  const bootstrapQueries = buildAnalyticsQueries({ now: day10 })
  assert.equal(bootstrapQueries.today, "2026-12-10")
  assert.equal(bootstrapQueries.yesterday, "2026-12-09")
  assert.match(bootstrapQueries.queryCompletedDelta, /blob3 < '2026-12-10'/)

  const first = mergeDownloadStats({
    previous: null,
    completedDelta: parseAnalyticsRows({
      data: [{ plugin_id: "ysu.library-seat", downloads: 100 }],
    }),
    downloads7d: new Map([
      ["ysu.library-seat", 30],
      ["community.brand-new", 5],
    ]),
    downloads30d: new Map([
      ["ysu.library-seat", 80],
      ["community.brand-new", 5],
    ]),
    knownPluginIds: new Set(["ysu.library-seat", "community.brand-new", "community.zero"]),
    now: day10,
  })
  assert.equal(first.lastCompletedDay, "2026-12-09")
  assert.deepEqual(first.plugins["ysu.library-seat"], {
    downloadsTotal: 100,
    downloads7d: 30,
    downloads30d: 80,
  })
  // Brand new plugin shows Day-1 live downloads via downloads30d floor.
  assert.deepEqual(first.plugins["community.brand-new"], {
    downloadsTotal: 5,
    downloads7d: 5,
    downloads30d: 5,
  })
  assert.equal("community.zero" in first.plugins, false)

  // Re-running on the same day produces null completedDelta query -> 100% idempotent.
  const sameDayQueries = buildAnalyticsQueries({
    lastCompletedDay: first.lastCompletedDay,
    now: new Date("2026-12-10T18:00:00Z"),
  })
  assert.equal(sameDayQueries.queryCompletedDelta, null)

  // Next day advances lastCompletedDay to 2026-12-10 and rolls over delta cleanly.
  const day11 = new Date("2026-12-11T00:15:00Z")
  const nextDayQueries = buildAnalyticsQueries({
    lastCompletedDay: first.lastCompletedDay,
    now: day11,
  })
  assert.match(nextDayQueries.queryCompletedDelta, /blob3 > '2026-12-09' AND blob3 < '2026-12-11'/)

  const second = mergeDownloadStats({
    previous: first,
    completedDelta: new Map([["ysu.library-seat", 12]]),
    downloads7d: new Map([["ysu.library-seat", 28]]),
    downloads30d: new Map([["ysu.library-seat", 75]]),
    now: day11,
  })
  assert.equal(second.lastCompletedDay, "2026-12-10")
  assert.deepEqual(second.plugins["ysu.library-seat"], {
    downloadsTotal: 112,
    downloads7d: 28,
    downloads30d: 75,
  })
})
