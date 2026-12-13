import { execFileSync } from "node:child_process"
import path from "node:path"
import { DIST_DIR, buildIndex } from "./lib/registry.mjs"
import { reportError } from "./lib/rules.mjs"

const ROOT_DIR = path.resolve(DIST_DIR, "..")

const IMMUTABLE_RELEASE_FIELDS = [
  "version",
  "apiVersion",
  "minAppVersion",
  "platforms",
  "formFactors",
  "nativeCapabilities",
  "hosts",
  "customHosts",
  "inject",
  "provides",
  "requires",
  "zipUrl",
  "sha256",
  "size",
  "publishedAt",
]

function git(args) {
  return execFileSync("git", args, {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function readJsonAtRef(ref, repoPath) {
  const raw = git(["show", `${ref}:${repoPath}`])
  return JSON.parse(raw)
}

function readPluginsAtRef(ref) {
  const output = git(["ls-tree", "-r", "--name-only", ref, "plugins"])
  if (!output) return []
  return output
    .split("\n")
    .filter((filePath) => filePath.endsWith(".json"))
    .map((filePath) => readJsonAtRef(ref, filePath))
}

function stableEqual(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
}

function main() {
  const baseRef = process.argv[2] || "origin/main"
  let mergeBase
  try {
    mergeBase = git(["merge-base", baseRef, "HEAD"])
  } catch (error) {
    throw new Error(
      `Unable to resolve merge-base against ${baseRef}: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  const failures = []

  // 1. Binary ZIP archives must not be committed under dist/plugins/ on main.
  const addedZips = git([
    "diff",
    "--name-status",
    "--diff-filter=A",
    mergeBase,
    "HEAD",
    "--",
    "dist/plugins/",
  ])
  if (addedZips) {
    for (const line of addedZips.split("\n")) {
      if (!line.trim()) continue
      failures.push(
        `Binary archives must not be committed to Git (hosted via Immutable Releases + R2): ${line}`
      )
    }
  }

  // 2. Published release entries in plugins/*.json cannot be mutated in place
  //    (archiving an entire plugin moves its metadata to archived/ and is allowed).
  const basePlugins = readPluginsAtRef(mergeBase)
  const headIndex = buildIndex()
  const headPlugins = new Map(headIndex.plugins.map((plugin) => [plugin.id, plugin]))

  for (const basePlugin of basePlugins) {
    const headPlugin = headPlugins.get(basePlugin.id)
    if (!headPlugin) continue
    const headVersions = new Map(headPlugin.versions.map((release) => [release.version, release]))
    for (const baseRelease of basePlugin.versions) {
      const label = `${basePlugin.id}@${baseRelease.version}`
      const headRelease = headVersions.get(baseRelease.version)
      if (!headRelease) {
        failures.push(`Published release was removed from index: ${label}`)
        continue
      }
      for (const field of IMMUTABLE_RELEASE_FIELDS) {
        const baseValue =
          field === "platforms" &&
          stableEqual(baseRelease[field], ["web", "android"]) &&
          stableEqual(headRelease[field], ["*"])
            ? ["*"]
            : baseRelease[field]
        if (!stableEqual(baseValue, headRelease[field])) {
          failures.push(
            `Published release ${label} mutated immutable field "${field}" (${JSON.stringify(baseValue)} -> ${JSON.stringify(headRelease[field])})`
          )
        }
      }
    }
  }

  if (failures.length > 0) {
    for (const message of failures) {
      console.error(`FAIL ${message}`)
    }
    throw new Error(
      `${failures.length} immutability violation(s) detected. Bump the plugin version instead of editing published releases.`
    )
  }

  console.log(`Immutability check passed against ${baseRef} (${mergeBase.slice(0, 7)})`)
}

try {
  main()
} catch (error) {
  reportError(error)
}
