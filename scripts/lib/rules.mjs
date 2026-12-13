import semver from "semver"

/**
 * Shared schema constants and predicates for the Orahako plugin registry.
 *
 * The public index shape mirrors `packages/core/sdk/src/market.ts` in
 * Youwenqwq/orahako. Package path rules mirror the client kernel so
 * archives accepted here are also accepted by the installer.
 */

export const SCHEMA_VERSION = 1
export const PLUGIN_API_VERSION = 1
export const RESERVED_ID_OWNER = "Youwenqwq/orahako-plugins"
export const REGISTRY_REPOSITORY = "orahako-community/plugin-registry"
export const TRUST_LEVELS = ["verified", "unreviewed"]
export const DEFAULT_TRUST_LEVEL = "verified"
export const RESERVED_ID_PREFIX = "orahako."
export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
export const SOURCE_REF_PATTERN = /^[A-Za-z0-9._/@+-]{1,128}$/
export const PLATFORMS = ["web", "android", "harmony", "ios", "desktop", "native", "*"]
export const FORM_FACTORS = ["desktop", "mobile"]
export const DISTRIBUTION_BASE_URL = (
  process.env.DISTRIBUTION_BASE_URL || "https://orahako-cdn.uwen.me"
).replace(/\/+$/, "")
export const GITHUB_RELEASE_BASE_URL = `https://github.com/${REGISTRY_REPOSITORY}/releases/download`
export const MARKET_INDEX_URL =
  "https://raw.githubusercontent.com/orahako-community/plugin-registry/index/plugins.json"

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/
export const CATEGORY_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
export const SHA256_PATTERN = /^[a-f0-9]{64}$/

export function releaseTag(pluginId, version) {
  return `${pluginId}@${version}`
}

export function releaseAssetName(pluginId, version) {
  return `${pluginId}-${version}.zip`
}

export function releaseArtifactPath(pluginId, version) {
  return `plugins/${pluginId}/${version}.zip`
}

export function expectedZipUrl(pluginId, version) {
  return `${DISTRIBUTION_BASE_URL}/${releaseArtifactPath(pluginId, version)}`
}

export function githubReleaseArchiveUrl(pluginId, version) {
  const tag = encodeURIComponent(releaseTag(pluginId, version))
  const asset = encodeURIComponent(releaseAssetName(pluginId, version))
  return `${GITHUB_RELEASE_BASE_URL}/${tag}/${asset}`
}
/**
 * Versioned runtime capability references such as `native.geolocation@1`.
 * The id uses lowercase DNS-like labels; the version is a positive integer.
 * Mirrors the `id@version` references accepted by `lib/native/native-plugin.ts`.
 */
export const NATIVE_CAPABILITY_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*@[1-9][0-9]*$/
export const DECLARED_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

const MAX_PACKAGE_PATH_LENGTH = 255
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/
const SAFE_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/

export class RegistryError extends Error {
  constructor(issues) {
    super(`Registry metadata is invalid:\n${issues.join("\n")}`)
    this.name = "RegistryError"
    this.issues = issues
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** A capability reference is a dotted id followed by `@<positive integer>`. */
export function isNativeCapabilityId(value) {
  return typeof value === "string" && NATIVE_CAPABILITY_PATTERN.test(value)
}

/** A declared host is a lowercase DNS hostname without scheme, port, or path. */
export function isValidDeclaredHost(value) {
  if (typeof value !== "string" || !value || value.length > 253 || !DECLARED_HOST_PATTERN.test(value)) {
    return false
  }
  try {
    const parsed = new URL(`https://${value}`)
    return parsed.hostname === value && parsed.port === "" && parsed.pathname === "/"
  } catch {
    return false
  }
}

/**
 * Validate an optional `hosts` list of declared external hostnames.
 *
 * Returns a copy of the list when every entry is a unique lowercase hostname;
 * otherwise records issues and returns `undefined`.
 */
export function validateDeclaredHostList(value, where, issues) {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push(`${where}: hosts must be a non-empty array when present`)
    return undefined
  }
  const seen = new Set()
  let valid = true
  for (const host of value) {
    if (!isValidDeclaredHost(host)) {
      issues.push(
        `${where}: hosts must contain lowercase hostnames without scheme, port, or path (got ${JSON.stringify(host)})`
      )
      valid = false
    } else if (seen.has(host)) {
      issues.push(`${where}: duplicate host "${host}"`)
      valid = false
    } else {
      seen.add(host)
    }
  }
  return valid ? [...value] : undefined
}

/**
 * Validate an optional root-service list (`inject` or `provides`).
 *
 * Returns a copy of the list when every entry is a unique non-empty service
 * name; otherwise records issues and returns `undefined`.
 */
export function validateServiceNameList(value, field, where, issues) {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push(`${where}: ${field} must be a non-empty array when present`)
    return undefined
  }
  const seen = new Set()
  let valid = true
  for (const name of value) {
    if (!isNonEmptyString(name)) {
      issues.push(`${where}: ${field} must contain non-empty service names`)
      valid = false
    } else if (seen.has(name)) {
      issues.push(`${where}: duplicate ${field} service "${name}"`)
      valid = false
    } else {
      seen.add(name)
    }
  }
  return valid ? [...value] : undefined
}

/**
 * Validate an optional `requires` map of plugin IDs to SemVer ranges.
 *
 * Returns a copy of the map when every key is a plugin ID other than the
 * release's own plugin and every value is a valid SemVer range; otherwise
 * records issues and returns `undefined`.
 */
export function validatePluginDependencies(value, pluginId, where, issues) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) {
    issues.push(`${where}: requires must be a non-empty object when present`)
    return undefined
  }
  let valid = true
  for (const [id, range] of Object.entries(value)) {
    if (!PLUGIN_ID_PATTERN.test(id)) {
      issues.push(`${where}: requires keys must be plugin IDs`)
      valid = false
    } else if (id === pluginId) {
      issues.push(`${where}: plugin must not require itself`)
      valid = false
    }
    if (!isNonEmptyString(range) || semver.validRange(range) === null) {
      issues.push(`${where}: requires["${id}"] must be a valid SemVer range`)
      valid = false
    }
  }
  return valid ? { ...value } : undefined
}

const WITHDRAWN_FIELDS = new Set(["reason", "replacedBy"])
const CATEGORY_FIELDS = new Set(["id", "labels", "icon"])

/**
 * Validate a `categories` list defining marketplace category order, localized
 * labels, and optional icon names.
 *
 * Returns normalized shallow copies for valid entries while recording every
 * schema issue into `issues`.
 */
export function validateCategoryList(categories, where, issues) {
  if (!Array.isArray(categories)) {
    issues.push(`${where}: categories must be an array`)
    return []
  }
  const ids = new Set()
  const normalized = []
  categories.forEach((entry, index) => {
    const entryWhere = `${where}[${index}]`
    const start = issues.length
    if (!isPlainObject(entry)) {
      issues.push(`${entryWhere}: must be an object`)
      return
    }
    for (const key of Object.keys(entry)) {
      if (!CATEGORY_FIELDS.has(key)) issues.push(`${entryWhere}: unknown field "${key}"`)
    }
    if (!isNonEmptyString(entry.id) || !CATEGORY_ID_PATTERN.test(entry.id)) {
      issues.push(`${entryWhere}: id must be a lowercase slug (e.g. "redshitone")`)
    } else if (ids.has(entry.id)) {
      issues.push(`${entryWhere}: duplicate category id ${entry.id}`)
    } else {
      ids.add(entry.id)
    }

    const labels = {}
    if (!isPlainObject(entry.labels) || Object.keys(entry.labels).length === 0) {
      issues.push(`${entryWhere}: labels must be a non-empty locale map`)
    } else {
      for (const [locale, text] of Object.entries(entry.labels)) {
        if (!isNonEmptyString(locale) || !isNonEmptyString(text)) {
          issues.push(`${entryWhere}: labels.${locale} must be a non-empty string`)
        } else {
          labels[locale] = text.trim()
        }
      }
    }

    if (entry.icon !== undefined && !isNonEmptyString(entry.icon)) {
      issues.push(`${entryWhere}: icon must be a non-empty string when present`)
    }

    if (issues.length > start) return
    normalized.push({
      id: entry.id,
      labels,
      ...(entry.icon !== undefined ? { icon: entry.icon.trim() } : {}),
    })
  })
  return normalized
}

/**
 * Validate an optional `withdrawn` soft-withdrawal object on a plugin entry.
 *
 * Returns a normalized copy when `reason` is a non-empty string and optional
 * `replacedBy` is a valid plugin ID different from `pluginId`; otherwise
 * records issues and returns `undefined`.
 */
export function validateWithdrawn(value, pluginId, where, issues) {
  if (!isPlainObject(value)) {
    issues.push(`${where}: withdrawn must be an object when present`)
    return undefined
  }
  let valid = true
  for (const key of Object.keys(value)) {
    if (!WITHDRAWN_FIELDS.has(key)) {
      issues.push(`${where}: withdrawn has unknown field "${key}"`)
      valid = false
    }
  }
  if (!isNonEmptyString(value.reason)) {
    issues.push(`${where}: withdrawn.reason must be a non-empty string`)
    valid = false
  }
  if (value.replacedBy !== undefined) {
    if (!isNonEmptyString(value.replacedBy) || !PLUGIN_ID_PATTERN.test(value.replacedBy)) {
      issues.push(`${where}: withdrawn.replacedBy must be a valid plugin id when present`)
      valid = false
    } else if (isNonEmptyString(pluginId) && value.replacedBy === pluginId) {
      issues.push(`${where}: withdrawn.replacedBy must not reference itself`)
      valid = false
    }
  }
  if (!valid) return undefined
  return {
    reason: value.reason,
    ...(value.replacedBy !== undefined ? { replacedBy: value.replacedBy } : {}),
  }
}

export function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0
}

/** A package-relative path is safe when every segment is a plain file name. */
export function isSafePackagePath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PACKAGE_PATH_LENGTH
  ) {
    return false
  }
  if (!SAFE_PATH.test(value)) return false
  return value.split("/").every((segment) => segment !== "." && segment !== ".." && SAFE_SEGMENT.test(segment))
}

export function isIsoTimestamp(value) {
  return (
    typeof value === "string" &&
    ISO_TIMESTAMP_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  )
}

export function isHttpsUrl(value) {
  if (typeof value !== "string" || /\s/.test(value) || !value.startsWith("https://")) return false
  try {
    return new URL(value).protocol === "https:"
  } catch {
    return false
  }
}

export function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

/** Print registry validation issues and mark a non-zero exit code. */
export function reportError(error) {
  if (error instanceof RegistryError) {
    for (const issue of error.issues) console.error(`error: ${issue}`)
    process.exitCode = 1
    return
  }
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
