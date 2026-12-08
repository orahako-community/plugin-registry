import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { verifyArchive } from "./lib/artifacts.mjs"
import { DIST_DIR, buildIndex, loadRawPlugins } from "./lib/registry.mjs"
import { githubReleaseArchiveUrl, releaseArtifactPath, reportError } from "./lib/rules.mjs"
import { buildPluginArchiveFromSource, downloadArchiveBytes } from "./lib/source-builder.mjs"

const ROOT_DIR = path.resolve(DIST_DIR, "..")

function git(args) {
  return execFileSync("git", args, {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function readBaseReleases(baseRef) {
  const existing = new Map()
  let mergeBase
  try {
    mergeBase = git(["merge-base", baseRef, "HEAD"])
  } catch {
    return existing
  }
  const output = git(["ls-tree", "-r", "--name-only", mergeBase, "plugins"])
  if (!output) return existing
  for (const filePath of output.split("\n").filter((f) => f.endsWith(".json"))) {
    const plugin = JSON.parse(git(["show", `${mergeBase}:${filePath}`]))
    existing.set(
      plugin.id,
      new Map((plugin.versions ?? []).map((release) => [release.version, release]))
    )
  }
  return existing
}

function formatListDiff(label, prev = [], next = []) {
  const prevSet = new Set(prev)
  const nextSet = new Set(next)
  const added = [...nextSet].filter((item) => !prevSet.has(item)).sort()
  const removed = [...prevSet].filter((item) => !nextSet.has(item)).sort()
  if (added.length === 0 && removed.length === 0) return null
  const parts = []
  if (added.length > 0) parts.push(`+**added**: ${added.map((x) => `\`${x}\``).join(", ")}`)
  if (removed.length > 0) parts.push(`-**removed**: ${removed.map((x) => `\`${x}\``).join(", ")}`)
  return `- **${label}**: ${parts.join(" | ")}`
}

async function resolveBytesForValidation({ plugin, release, rawPlugin, rawRelease, isNew }) {
  const label = `${plugin.id}@${release.version}`
  const localPath = path.join(DIST_DIR, releaseArtifactPath(plugin.id, release.version))
  if (fs.existsSync(localPath)) {
    return { bytes: new Uint8Array(fs.readFileSync(localPath)), source: `local:dist/${releaseArtifactPath(plugin.id, release.version)}` }
  }
  if (isNew) {
    if (!rawRelease.sourceRef || !rawPlugin.repository) {
      throw new Error(
        `${label}: new releases must provide repository and sourceRef for reproducible source builds`
      )
    }
    return {
      bytes: buildPluginArchiveFromSource({
        repository: rawPlugin.repository,
        sourceRef: rawRelease.sourceRef,
        sourcePath: rawPlugin.sourcePath,
        label,
      }),
      source: `sourceBuild:${rawPlugin.repository}@${rawRelease.sourceRef}`,
    }
  }
  // Already published release: verify live R2 URL (or GitHub Immutable Release archive).
  const candidates = [release.zipUrl, githubReleaseArchiveUrl(plugin.id, release.version)]
  let lastError
  for (const url of candidates) {
    try {
      return { bytes: await downloadArchiveBytes(url, label), source: url }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error(`${label}: no artifact source available`)
}

async function main() {
  const argv = process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2)
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: "string" },
      "changed-only": { type: "boolean", default: false },
      "audit-report": { type: "string" },
    },
  })

  const index = buildIndex()
  const rawById = new Map(loadRawPlugins().map((plugin) => [plugin.id, plugin]))
  const baseReleases = values.base ? readBaseReleases(values.base) : new Map()

  const targets = []
  for (const plugin of index.plugins) {
    const basePluginVersions = baseReleases.get(plugin.id)
    for (const release of plugin.versions) {
      const isNew = values.base ? !basePluginVersions?.has(release.version) : false
      if (values["changed-only"] && !isNew) continue
      targets.push({ plugin, release, isNew })
    }
  }

  console.log(`Validating ${targets.length} release artifact(s)`)
  const auditSections = []
  let failures = 0

  for (const { plugin, release, isNew } of targets) {
    const label = `${plugin.id}@${release.version}`
    const rawPlugin = rawById.get(plugin.id) ?? {}
    const rawRelease = (rawPlugin.versions ?? []).find((entry) => entry.version === release.version) ?? {}

    try {
      const { bytes, source } = await resolveBytesForValidation({
        plugin,
        release,
        rawPlugin,
        rawRelease,
        isNew,
      })
      verifyArchive(bytes, plugin, release, { strictCustomHosts: isNew })
      console.log(`ok ${label} <- ${source}`)

      if (isNew) {
        const prevVersions = plugin.versions.filter((v) => v.version !== release.version)
        const prev = prevVersions[0]
        const customHostsChanged = Boolean(prev?.customHosts) !== Boolean(release.customHosts)
        const diffs = [
          formatListDiff("hosts", prev?.hosts, release.hosts),
          ...(customHostsChanged
            ? [
                `- **customHosts**: \`${Boolean(prev?.customHosts)}\` → \`${Boolean(release.customHosts)}\``,
              ]
            : []),
          formatListDiff("inject", prev?.inject, release.inject),
          formatListDiff("provides", prev?.provides, release.provides),
          formatListDiff("nativeCapabilities", prev?.nativeCapabilities, release.nativeCapabilities),
        ].filter(Boolean)

        const lines = [
          `### \`${label}\` (${plugin.trust})`,
          `- **Artifact Source**: \`${source}\``,
          `- **Size**: \`${release.size}\` bytes`,
          `- **SHA-256**: \`${release.sha256}\``,
          ...(plugin.homepage ? [`- **Homepage**: ${plugin.homepage}`] : []),
          ...(rawPlugin.repository
            ? [
                `- **Source**: https://github.com/${rawPlugin.repository}${
                  rawRelease.sourceRef ? `/tree/${rawRelease.sourceRef}` : ""
                }${rawPlugin.sourcePath ? ` (${rawPlugin.sourcePath})` : ""}`,
              ]
            : []),
          ...(diffs.length > 0
            ? ["", "**Permission / Capability Changes vs Previous Release:**", ...diffs]
            : [
                "- **Permissions**: No changes to `hosts`, `customHosts`, `inject`, `provides`, or `nativeCapabilities`.",
              ]),
        ]
        auditSections.push(lines.join("\n"))
      }
    } catch (error) {
      failures += 1
      console.error(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (values["audit-report"]) {
    const report =
      auditSections.length > 0
        ? `## Plugin Release Audit Summary\n\n${auditSections.join("\n\n---\n\n")}\n`
        : "## Plugin Release Audit Summary\n\nNo new plugin releases in this PR.\n"
    fs.mkdirSync(path.dirname(values["audit-report"]), { recursive: true })
    fs.writeFileSync(values["audit-report"], report)
  }

  if (failures > 0) {
    throw new Error(`${failures} of ${targets.length} release artifact(s) failed validation`)
  }
  console.log(`Validated ${targets.length} release artifact(s)`)
}

main().catch(reportError)
