import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { canonicalizeArchive } from "./artifacts.mjs"
import { isNonEmptyString, isPlainObject } from "./rules.mjs"

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url))
const REGISTRY_ORAHAKO_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "orahako")

/**
 * Strict environment variable allowlist passed to git/package-manager/packer
 * child processes so host/CI credentials (`GH_TOKEN`, `R2_*`, `REGISTRY_TOKEN`,
 * `AUTO_MERGE_TOKEN`, etc.) are never exposed to untrusted plugin repositories.
 */
export const ALLOWED_BUILD_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
])

/** Build a sanitized environment object for untrusted plugin source builds. */
export function buildSanitizedEnv(sourceEnv = process.env) {
  const env = {}
  for (const key of ALLOWED_BUILD_ENV_KEYS) {
    const value = sourceEnv[key]
    if (typeof value === "string") {
      env[key] = value
    }
  }
  env.COREPACK_ENABLE_STRICT = "0"
  env.COREPACK_ENABLE_AUTO_PIN = "0"
  env.npm_config_ignore_scripts = "true"
  return env
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: buildSanitizedEnv(),
  })
}

function hasDeclaredDependencies(pkgDir) {
  const pkgPath = path.join(pkgDir, "package.json")
  if (!fs.existsSync(pkgPath)) return false
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"))
  } catch {
    return true
  }
  if (!isPlainObject(pkg)) return false
  return (
    (isPlainObject(pkg.dependencies) && Object.keys(pkg.dependencies).length > 0) ||
    (isPlainObject(pkg.optionalDependencies) && Object.keys(pkg.optionalDependencies).length > 0)
  )
}

/**
 * Determine the frozen-lockfile dependency installation command for a cloned
 * plugin repository. Always disables lifecycle scripts and refuses to fall back
 * to an unpinned install when dependencies are declared without a lockfile.
 */
export function resolveDependencyInstallPlan(repoDir, targetDir, label = "source") {
  const pnpmArgs = [
    "install",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--config.minimum-release-age-exclude=@orahako/*",
  ]
  if (fs.existsSync(path.join(repoDir, "pnpm-lock.yaml"))) {
    return {
      cmd: "pnpm",
      args: pnpmArgs,
      cwd: repoDir,
    }
  }
  if (fs.existsSync(path.join(targetDir, "pnpm-lock.yaml"))) {
    return {
      cmd: "pnpm",
      args: pnpmArgs,
      cwd: targetDir,
    }
  }
  if (fs.existsSync(path.join(repoDir, "package-lock.json"))) {
    return {
      cmd: "npm",
      args: ["ci", "--ignore-scripts"],
      cwd: repoDir,
    }
  }
  if (fs.existsSync(path.join(targetDir, "package-lock.json"))) {
    return {
      cmd: "npm",
      args: ["ci", "--ignore-scripts"],
      cwd: targetDir,
    }
  }
  if (
    hasDeclaredDependencies(targetDir) ||
    (targetDir !== repoDir && hasDeclaredDependencies(repoDir))
  ) {
    throw new Error(
      `${label}: missing pnpm-lock.yaml or package-lock.json; a frozen lockfile is required for reproducible source builds`
    )
  }
  return null
}

/**
 * Clone `<repository>` at pinned `<sourceRef>`, install dependencies with
 * lifecycle scripts disabled from a frozen lockfile, pack `<sourcePath>` using
 * the registry's pinned `@orahako/cli`, and return canonicalized ZIP bytes.
 */
export function buildPluginArchiveFromSource({ repository, sourceRef, sourcePath, label }) {
  if (!isNonEmptyString(repository) || !isNonEmptyString(sourceRef)) {
    throw new Error(`${label ?? "source"}: repository and sourceRef are required for source builds`)
  }
  if (!fs.existsSync(REGISTRY_ORAHAKO_BIN)) {
    throw new Error(
      `Registry @orahako/cli binary not found at ${REGISTRY_ORAHAKO_BIN}; run pnpm install first`
    )
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orahako-src-"))
  const repoDir = path.join(tmpRoot, "repo")
  const outZip = path.join(tmpRoot, "out.zip")

  try {
    const repoUrl = `https://github.com/${repository}.git`
    fs.mkdirSync(repoDir, { recursive: true })
    run("git", ["init"], repoDir)
    run("git", ["remote", "add", "origin", repoUrl], repoDir)
    run("git", ["fetch", "--depth", "1", "origin", sourceRef], repoDir)
    run("git", ["checkout", "--detach", "FETCH_HEAD"], repoDir)

    const targetDir = isNonEmptyString(sourcePath) ? path.join(repoDir, sourcePath) : repoDir
    if (!fs.existsSync(targetDir)) {
      throw new Error(
        `${label ?? repository}: sourcePath "${sourcePath}" not found in ${repository}@${sourceRef}`
      )
    }

    const installPlan = resolveDependencyInstallPlan(
      repoDir,
      targetDir,
      label ?? `${repository}@${sourceRef}`
    )
    if (installPlan) {
      run(installPlan.cmd, installPlan.args, installPlan.cwd)
    }

    run(REGISTRY_ORAHAKO_BIN, ["pack", targetDir, outZip, "--strict"], targetDir)

    const rawBytes = new Uint8Array(fs.readFileSync(outZip))
    return canonicalizeArchive(rawBytes, label ?? `${repository}@${sourceRef}`)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

/** Check whether an archive exists at a public HTTPS URL via HTTP HEAD. */
export async function urlExists(url, label = url, { followRedirects = true } = {}) {
  const response = await fetch(url, {
    method: "HEAD",
    redirect: followRedirects ? "follow" : "manual",
    headers: { "User-Agent": "Orahako-Plugin-Registry/1.0" },
    signal: AbortSignal.timeout(30_000),
  })
  if (response.ok) return true
  if (!followRedirects && response.status >= 300 && response.status < 400) return true
  if (response.status === 404 || response.status === 410) return false
  throw new Error(`${label}: unexpected HTTP ${response.status} checking ${url}`)
}

/** Download raw bytes from an HTTPS URL (follows redirects). */
export async function downloadArchiveBytes(url, label = url) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "Orahako-Plugin-Registry/1.0" },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} downloading ${url}`)
  }
  return new Uint8Array(await response.arrayBuffer())
}
