import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { verifyArchive } from "./lib/artifacts.mjs"
import { createR2Client, resolveR2Config } from "./lib/r2.mjs"
import { DIST_DIR, buildIndex, loadRawPlugins } from "./lib/registry.mjs"
import {
  REGISTRY_REPOSITORY,
  githubReleaseArchiveUrl,
  releaseArtifactPath,
  releaseAssetName,
  releaseTag,
  reportError,
} from "./lib/rules.mjs"
import { downloadArchiveBytes } from "./lib/source-builder.mjs"

function ghReleaseExists(tag) {
  try {
    execFileSync("gh", ["release", "view", tag, "--repo", REGISTRY_REPOSITORY], {
      stdio: ["ignore", "ignore", "ignore"],
    })
    return true
  } catch {
    return false
  }
}

function createGhRelease(tag, assetFile, { plugin, release, rawPlugin, rawRelease }) {
  const notes = [
    `Immutable archive for \`${plugin.id}@${release.version}\` (API v${release.apiVersion}).`,
    "",
    `- **SHA-256**: \`${release.sha256}\``,
    `- **Size**: \`${release.size}\` bytes`,
    `- **Primary CDN (R2)**: ${release.zipUrl}`,
    ...(rawPlugin.repository ? [`- **Source Repository**: https://github.com/${rawPlugin.repository}`] : []),
    ...(rawRelease.sourceRef ? [`- **Source Ref**: \`${rawRelease.sourceRef}\``] : []),
  ].join("\n")

  const notesFile = path.join(path.dirname(assetFile), "release-notes.md")
  fs.writeFileSync(notesFile, `${notes}\n`)
  execFileSync(
    "gh",
    [
      "release",
      "create",
      tag,
      assetFile,
      "--repo",
      REGISTRY_REPOSITORY,
      "--title",
      tag,
      "--notes-file",
      notesFile,
    ],
    { stdio: "inherit" }
  )
}

async function resolveArchiveBytes({ plugin, release, releaseExists }) {
  const label = `${plugin.id}@${release.version}`
  const localPath = path.join(DIST_DIR, releaseArtifactPath(plugin.id, release.version))
  if (fs.existsSync(localPath)) {
    return new Uint8Array(fs.readFileSync(localPath))
  }
  if (releaseExists) {
    return downloadArchiveBytes(githubReleaseArchiveUrl(plugin.id, release.version), label)
  }
  try {
    return await downloadArchiveBytes(release.zipUrl, label)
  } catch (error) {
    throw new Error(
      `${label}: archive missing from staged dist/ artifact and mirrors (${error instanceof Error ? error.message : String(error)}); run prepare:artifacts in an unprivileged build job first`
    )
  }
}

async function main() {
  const dryRun = process.argv.includes("--dry-run")
  const r2Config = resolveR2Config()
  if (!r2Config && !dryRun) {
    throw new Error("R2_ENDPOINT, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are required")
  }
  const r2 = r2Config ? createR2Client(r2Config) : null

  const index = buildIndex()
  const rawById = new Map(loadRawPlugins().map((plugin) => [plugin.id, plugin]))

  let publishedGh = 0
  let publishedR2 = 0
  let skipped = 0

  for (const plugin of index.plugins) {
    const rawPlugin = rawById.get(plugin.id)
    const rawVersions = new Map((rawPlugin?.versions ?? []).map((entry) => [entry.version, entry]))

    for (const release of plugin.versions) {
      const label = `${plugin.id}@${release.version}`
      const tag = releaseTag(plugin.id, release.version)
      const assetName = releaseAssetName(plugin.id, release.version)
      const r2Key = releaseArtifactPath(plugin.id, release.version)
      const rawRelease = rawVersions.get(release.version) ?? {}

      const releaseExists = ghReleaseExists(tag)
      const r2Exists = r2 ? (await r2.headObject(r2Key)).exists : false

      if (releaseExists && r2Exists) {
        skipped += 1
        continue
      }

      console.log(
        `Publishing ${label} (githubRelease=${releaseExists ? "exists" : "missing"}, r2=${r2Exists ? "exists" : "missing"})`
      )

      const bytes = await resolveArchiveBytes({
        plugin,
        release,
        releaseExists,
      })
      verifyArchive(bytes, plugin, release)

      if (dryRun) {
        console.log(`  [dry-run] verified ${label} (${bytes.byteLength} bytes, sha256 ${release.sha256})`)
        continue
      }

      if (!releaseExists) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orahako-release-"))
        try {
          const assetFile = path.join(tmpDir, assetName)
          fs.writeFileSync(assetFile, bytes)
          createGhRelease(tag, assetFile, { plugin, release, rawPlugin, rawRelease })
          publishedGh += 1
          console.log(`  ok GitHub Release ${tag}/${assetName}`)
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true })
        }
      }

      if (!r2Exists && r2) {
        await r2.putObject(r2Key, bytes, {
          contentType: "application/zip",
          cacheControl: "public, max-age=31536000, immutable",
        })
        publishedR2 += 1
        console.log(`  ok R2 ${r2Key}`)
      }
    }
  }

  console.log(
    `Publish complete: ${publishedGh} GitHub Release(s), ${publishedR2} R2 object(s) uploaded, ${skipped} already up-to-date`
  )
}

main().catch(reportError)
