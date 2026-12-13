import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { parseArgs } from "node:util"
import semver from "semver"
import { inspectArchive, verifyArchive } from "./lib/artifacts.mjs"
import {
  DIST_DIR,
  PLUGINS_DIR,
  buildIndex,
  serializeJson,
} from "./lib/registry.mjs"
import {
  DEFAULT_TRUST_LEVEL,
  PLATFORMS,
  PLUGIN_API_VERSION,
  PLUGIN_ID_PATTERN,
  TRUST_LEVELS,
  expectedZipUrl,
  isHttpsUrl,
  isNonEmptyString,
  isPlainObject,
  reportError,
} from "./lib/rules.mjs"

const USAGE = `Usage: pnpm run ingest <path/to/plugin.zip> [options]

Ingest a built API v1 plugin ZIP into registry metadata without committing the
binary ZIP to Git: updates or creates plugins/<id>.json with R2 zipUrl,
source provenance (sourceRef), and validates the registry index and archive.

Options:
  --source-ref <ref>       Pinned git commit SHA or tag in the plugin repository
  --changelog <text>       Release note for this version
  --platforms <a,b>        Comma-separated platforms (default: previous release or web,android)
  --published-at <iso>     ISO-8601 UTC timestamp (default: current UTC time)
  --trust <level>          verified | unreviewed (new plugin; default: verified)
  --repository <owner/repo> GitHub repository slug (new plugin; inferred from homepage)
  --name <text>            Display name (new plugin; default: manifest.name)
  --summary <text>         Short summary (new plugin; default: manifest.description)
  --author <text>          Author name (new plugin; default: manifest.author)
  --homepage <url>         HTTPS homepage URL (default: manifest.homepage or repo URL)
  --categories <a,b>       Comma-separated categories (new plugin; default: manifest.categories or kind)
  --source-path <path>     Source path inside repository (optional)
  --dry-run                Validate and print planned changes without writing any files
  -h, --help               Show this help message
`

function parseCli(argv) {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv
  const { values, positionals } = parseArgs({
    args: normalized,
    allowPositionals: true,
    options: {
      "source-ref": { type: "string" },
      changelog: { type: "string" },
      platforms: { type: "string" },
      "published-at": { type: "string" },
      trust: { type: "string" },
      repository: { type: "string" },
      name: { type: "string" },
      summary: { type: "string" },
      author: { type: "string" },
      homepage: { type: "string" },
      categories: { type: "string" },
      "source-path": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (values.help) {
    console.log(USAGE)
    return null
  }
  if (positionals.length !== 1) {
    throw new Error(`Expected exactly one <zip-path> argument.\n\n${USAGE}`)
  }
  return { zipPath: path.resolve(positionals[0]), options: values }
}

function parseList(value, label) {
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (items.length === 0) {
    throw new Error(`--${label} must contain at least one non-empty value`)
  }
  return items
}

function nowIsoUtc() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
}

function inferGitHubSource(homepage) {
  if (!isNonEmptyString(homepage)) return {}
  const match = homepage.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/tree\/[^/]+\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*))?\/?$/
  )
  if (!match) return {}
  return {
    repository: match[1],
    sourcePath: match[2],
  }
}

function buildReleaseEntry(
  manifest,
  { sha256, size, platforms, publishedAt, changelog, sourceRef }
) {
  const release = {
    version: manifest.version,
    apiVersion: manifest.apiVersion,
  }
  if (isNonEmptyString(manifest.minAppVersion)) {
    release.minAppVersion = manifest.minAppVersion
  }
  if (Array.isArray(manifest.nativeCapabilities) && manifest.nativeCapabilities.length > 0) {
    release.nativeCapabilities = [...manifest.nativeCapabilities]
  }
  if (Array.isArray(manifest.hosts) && manifest.hosts.length > 0) {
    release.hosts = [...manifest.hosts]
  }
  if (typeof manifest.customHosts === "boolean") {
    release.customHosts = manifest.customHosts
  }
  if (Array.isArray(manifest.inject) && manifest.inject.length > 0) {
    release.inject = [...manifest.inject]
  }
  if (Array.isArray(manifest.provides) && manifest.provides.length > 0) {
    release.provides = [...manifest.provides]
  }
  if (isPlainObject(manifest.requires) && Object.keys(manifest.requires).length > 0) {
    release.requires = { ...manifest.requires }
  }
  release.platforms = platforms
  if (Array.isArray(manifest.formFactors) && manifest.formFactors.length > 0) {
    release.formFactors = [...manifest.formFactors]
  }
  release.zipUrl = expectedZipUrl(manifest.id, manifest.version)
  release.sha256 = sha256
  release.size = size
  release.publishedAt = publishedAt
  if (isNonEmptyString(changelog)) {
    release.changelog = changelog
  }
  if (isNonEmptyString(sourceRef)) {
    release.sourceRef = sourceRef
  }
  return release
}

function buildNewPluginMetadata(manifest, release, options) {
  const name = options.name ?? manifest.name
  const summary = options.summary ?? manifest.description
  const author = options.author ?? manifest.author
  const homepage = options.homepage ?? manifest.homepage
  const categories = options.categories
    ? parseList(options.categories, "categories")
    : Array.isArray(manifest.categories) && manifest.categories.length > 0
      ? [...manifest.categories]
      : isNonEmptyString(manifest.kind)
        ? [manifest.kind]
        : undefined
  const inferred = inferGitHubSource(homepage)
  const inferredRepo = options.repository ?? inferred.repository
  const trust = options.trust ?? DEFAULT_TRUST_LEVEL

  if (!TRUST_LEVELS.includes(trust)) {
    throw new Error(`--trust must be one of ${TRUST_LEVELS.join(", ")}`)
  }

  const repository = inferredRepo
  const sourcePath = options["source-path"] ?? inferred.sourcePath
  const resolvedHomepage =
    isNonEmptyString(homepage) && isHttpsUrl(homepage)
      ? homepage
      : isNonEmptyString(repository)
        ? `https://github.com/${repository}`
        : undefined

  const missing = []
  if (!isNonEmptyString(name)) missing.push("--name (or manifest.name)")
  if (!isNonEmptyString(summary)) missing.push("--summary (or manifest.description)")
  if (!isNonEmptyString(author)) missing.push("--author (or manifest.author)")
  if (!Array.isArray(categories) || categories.length === 0) {
    missing.push("--categories (or manifest.categories)")
  }
  if (!isNonEmptyString(repository)) {
    missing.push("--repository <owner/repo>")
  }
  if (missing.length > 0) {
    throw new Error(
      `New plugin ${manifest.id} is missing required metadata: ${missing.join(", ")}`
    )
  }

  return {
    id: manifest.id,
    name,
    summary,
    author,
    ...(isNonEmptyString(resolvedHomepage) ? { homepage: resolvedHomepage } : {}),
    ...(isNonEmptyString(manifest.icon) ? { icon: manifest.icon } : {}),
    categories,
    repository,
    ...(isNonEmptyString(sourcePath) ? { sourcePath } : {}),
    trust,
    versions: [release],
  }
}

function updateExistingPluginMetadata(existing, manifest, release) {
  if (existing.versions.some((entry) => entry.version === release.version)) {
    throw new Error(
      `Release ${manifest.id}@${release.version} already exists in plugins/${manifest.id}.json; published versions are immutable`
    )
  }
  const versions = [release, ...existing.versions].sort((left, right) =>
    semver.rcompare(left.version, right.version)
  )
  const updated = { ...existing, versions }
  if (versions[0].version === release.version) {
    if (isNonEmptyString(manifest.name)) {
      updated.name = manifest.name
    }
    if (isNonEmptyString(manifest.author)) {
      updated.author = manifest.author
    }
    if (isNonEmptyString(manifest.homepage) && isHttpsUrl(manifest.homepage)) {
      updated.homepage = manifest.homepage
    }
    if (isNonEmptyString(manifest.icon)) {
      updated.icon = manifest.icon
    }
  }
  return updated
}

function main() {
  const parsed = parseCli(process.argv.slice(2))
  if (parsed === null) return
  const { zipPath, options } = parsed

  if (!fs.existsSync(zipPath)) {
    throw new Error(`Archive not found: ${zipPath}`)
  }
  const bytes = fs.readFileSync(zipPath)
  const { manifest, sha256, size } = inspectArchive(bytes, path.basename(zipPath))

  if (!isNonEmptyString(manifest.id) || !PLUGIN_ID_PATTERN.test(manifest.id)) {
    throw new Error(`Invalid manifest id: ${JSON.stringify(manifest.id)}`)
  }
  if (!isNonEmptyString(manifest.version) || !semver.valid(manifest.version)) {
    throw new Error(`Invalid manifest version: ${JSON.stringify(manifest.version)}`)
  }
  if (manifest.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(
      `Unsupported manifest apiVersion ${JSON.stringify(manifest.apiVersion)} (expected ${PLUGIN_API_VERSION})`
    )
  }

  const pluginMetaPath = path.join(PLUGINS_DIR, `${manifest.id}.json`)
  const isNewPlugin = !fs.existsSync(pluginMetaPath)
  const existingMeta = isNewPlugin
    ? undefined
    : JSON.parse(fs.readFileSync(pluginMetaPath, "utf8"))

  const platforms = options.platforms
    ? parseList(options.platforms, "platforms")
    : Array.isArray(existingMeta?.versions?.[0]?.platforms) &&
        existingMeta.versions[0].platforms.length > 0
      ? [...existingMeta.versions[0].platforms]
      : ["web", "native"]

  const publishedAt = options["published-at"] ?? nowIsoUtc()
  const release = buildReleaseEntry(manifest, {
    sha256,
    size,
    platforms,
    publishedAt,
    changelog: options.changelog,
    sourceRef: options["source-ref"],
  })

  const nextMeta = isNewPlugin
    ? buildNewPluginMetadata(manifest, release, options)
    : updateExistingPluginMetadata(existingMeta, manifest, release)

  verifyArchive(bytes, nextMeta, release, { strictCustomHosts: true })

  if (options["dry-run"]) {
    console.log(`[dry-run] ${isNewPlugin ? "Create" : "Update"} plugins/${manifest.id}.json`)
    console.log(`[dry-run] Artifact verified (${size} bytes, sha256 ${sha256}; not committed to Git)`)
    console.log(serializeJson(nextMeta))
    return
  }

  const previousMetaText = isNewPlugin ? undefined : fs.readFileSync(pluginMetaPath, "utf8")
  fs.mkdirSync(PLUGINS_DIR, { recursive: true })
  fs.writeFileSync(pluginMetaPath, serializeJson(nextMeta))

  try {
    const index = buildIndex()
    console.log(
      `Ingested ${manifest.id}@${manifest.version} (${isNewPlugin ? "new plugin" : "new release"})`
    )
    console.log(`  zipUrl:   ${release.zipUrl}`)
    console.log(`  sha256:   ${sha256}`)
    console.log(`  metadata: plugins/${manifest.id}.json`)
    console.log(`  index:    validated (${index.plugins.length} plugins, updatedAt ${index.updatedAt})`)
  } catch (error) {
    if (previousMetaText === undefined) {
      fs.rmSync(pluginMetaPath, { force: true })
    } else {
      fs.writeFileSync(pluginMetaPath, previousMetaText)
    }
    throw error
  }
}

try {
  main()
} catch (error) {
  reportError(error)
}
