import fs from "node:fs"
import path from "node:path"
import { verifyArchive } from "./lib/artifacts.mjs"
import { DIST_DIR, buildIndex, loadRawPlugins } from "./lib/registry.mjs"
import {
  githubReleaseArchiveUrl,
  releaseArtifactPath,
  reportError,
} from "./lib/rules.mjs"
import {
  buildPluginArchiveFromSource,
  downloadArchiveBytes,
  urlExists,
} from "./lib/source-builder.mjs"

async function stageReleaseArchive({ plugin, release, rawPlugin, rawRelease, ghExists, r2Exists }) {
  const label = `${plugin.id}@${release.version}`
  const localPath = path.join(DIST_DIR, releaseArtifactPath(plugin.id, release.version))
  if (fs.existsSync(localPath)) {
    const bytes = new Uint8Array(fs.readFileSync(localPath))
    verifyArchive(bytes, plugin, release)
    return { source: `local:dist/${releaseArtifactPath(plugin.id, release.version)}`, bytes }
  }

  let bytes
  let source
  if (ghExists) {
    const url = githubReleaseArchiveUrl(plugin.id, release.version)
    bytes = await downloadArchiveBytes(url, label)
    source = url
  } else if (r2Exists) {
    bytes = await downloadArchiveBytes(release.zipUrl, label)
    source = release.zipUrl
  } else if (rawRelease.sourceRef && rawPlugin.repository) {
    bytes = buildPluginArchiveFromSource({
      repository: rawPlugin.repository,
      sourceRef: rawRelease.sourceRef,
      sourcePath: rawPlugin.sourcePath,
      label,
    })
    source = `sourceBuild:${rawPlugin.repository}@${rawRelease.sourceRef}`
  } else {
    throw new Error(`${label}: missing both published mirrors and sourceRef for source build`)
  }

  verifyArchive(bytes, plugin, release)
  fs.mkdirSync(path.dirname(localPath), { recursive: true })
  fs.writeFileSync(localPath, bytes)
  return { source, bytes }
}

const CHECK_CONCURRENCY = 8

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let nextIndex = 0
  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current], current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()))
  return results
}

async function main() {
  const dryRun = process.argv.includes("--dry-run")
  const index = buildIndex()
  const rawById = new Map(loadRawPlugins().map((plugin) => [plugin.id, plugin]))

  const entries = []
  for (const plugin of index.plugins) {
    const rawPlugin = rawById.get(plugin.id) ?? {}
    const rawVersions = new Map((rawPlugin.versions ?? []).map((entry) => [entry.version, entry]))
    for (const release of plugin.versions) {
      entries.push({
        plugin,
        release,
        rawPlugin,
        rawRelease: rawVersions.get(release.version) ?? {},
      })
    }
  }

  const statuses = await mapWithConcurrency(entries, CHECK_CONCURRENCY, async ({ plugin, release }) => {
    const label = `${plugin.id}@${release.version}`
    const ghUrl = githubReleaseArchiveUrl(plugin.id, release.version)
    const [r2Exists, ghExists] = await Promise.all([
      urlExists(release.zipUrl, label, { followRedirects: true }),
      urlExists(ghUrl, label, { followRedirects: false }),
    ])
    return { r2Exists, ghExists }
  })

  let staged = 0
  let skipped = 0

  for (let i = 0; i < entries.length; i += 1) {
    const { plugin, release, rawPlugin, rawRelease } = entries[i]
    const { r2Exists, ghExists } = statuses[i]
    const label = `${plugin.id}@${release.version}`

    if (r2Exists && ghExists) {
      skipped += 1
      continue
    }

    console.log(
      `Preparing ${label} (githubRelease=${ghExists ? "exists" : "missing"}, r2=${r2Exists ? "exists" : "missing"})`
    )
    if (dryRun) {
      staged += 1
      continue
    }

    const { source, bytes } = await stageReleaseArchive({
      plugin,
      release,
      rawPlugin,
      rawRelease,
      ghExists,
      r2Exists,
    })
    staged += 1
    console.log(`  ok staged ${label} (${bytes.byteLength} bytes) <- ${source}`)
  }

  console.log(`Prepare complete: ${staged} archive(s) staged, ${skipped} already up-to-date`)
}

main().catch(reportError)
