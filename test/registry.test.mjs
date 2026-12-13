import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { zipSync } from "fflate"
import { verifyArchive } from "../scripts/lib/artifacts.mjs"
import { buildIndex, validatePluginMetadata } from "../scripts/lib/registry.mjs"
import {
  DEFAULT_TRUST_LEVEL,
  RESERVED_ID_OWNER,
  TRUST_LEVELS,
  expectedZipUrl,
} from "../scripts/lib/rules.mjs"
import { validatePublicIndex } from "../scripts/lib/schema.mjs"
import {
  buildSanitizedEnv,
  resolveDependencyInstallPlan,
} from "../scripts/lib/source-builder.mjs"

function makeRelease(pluginId = "example.demo", version = "1.0.0", overrides = {}) {
  return {
    version,
    apiVersion: 1,
    platforms: ["*"],
    zipUrl: expectedZipUrl(pluginId, version),
    sha256: "a".repeat(64),
    size: 1024,
    publishedAt: "2026-12-02T00:00:00Z",
    ...overrides,
  }
}

function makePublicPlugin(overrides = {}) {
  const id = overrides.id ?? "example.demo"
  return {
    id,
    name: "Demo Plugin",
    summary: "A demo plugin",
    author: "Orahako",
    trust: "verified",
    homepage: "https://github.com/example/demo",
    categories: ["utility"],
    versions: [makeRelease(id)],
    ...overrides,
  }
}

function makePublicIndex(pluginOverrides = {}) {
  return {
    schemaVersion: 1,
    updatedAt: "2026-12-02T00:00:00Z",
    plugins: [makePublicPlugin(pluginOverrides)],
  }
}

function makeRawPlugin(overrides = {}) {
  const id = overrides.id ?? "example.demo"
  return {
    id,
    name: "Demo Plugin",
    summary: "A demo plugin",
    author: "Orahako",
    homepage: "https://github.com/example/demo",
    categories: ["utility"],
    repository: "example/demo",
    trust: "verified",
    versions: [makeRelease(id)],
    ...overrides,
  }
}

test("constants expose unified trust levels and renamed repository", () => {
  assert.deepEqual(TRUST_LEVELS, ["verified", "unreviewed"])
  assert.equal(DEFAULT_TRUST_LEVEL, "verified")
  assert.equal(RESERVED_ID_OWNER, "Youwenqwq/orahako-plugins")
})

test("validatePublicIndex accepts verified and unreviewed trust levels", () => {
  for (const trust of ["verified", "unreviewed"]) {
    const index = makePublicIndex({ trust })
    assert.equal(validatePublicIndex(index).plugins[0].trust, trust)
  }
})

test("validatePublicIndex rejects legacy official/community and missing trust", () => {
  for (const trust of ["official", "community", "", undefined]) {
    const index = makePublicIndex({ trust })
    if (trust === undefined) delete index.plugins[0].trust
    assert.throws(
      () => validatePublicIndex(index),
      /trust must be one of verified, unreviewed/
    )
  }
})

test("validatePublicIndex accepts valid withdrawn metadata", () => {
  const withoutReplacedBy = makePublicIndex({
    withdrawn: { reason: "Superseded by a new version" },
  })
  assert.deepEqual(validatePublicIndex(withoutReplacedBy).plugins[0].withdrawn, {
    reason: "Superseded by a new version",
  })

  const withReplacedBy = makePublicIndex({
    withdrawn: {
      reason: "Migrated to new plugin",
      replacedBy: "example.replacement",
    },
  })
  assert.deepEqual(validatePublicIndex(withReplacedBy).plugins[0].withdrawn, {
    reason: "Migrated to new plugin",
    replacedBy: "example.replacement",
  })
})

test("validatePublicIndex rejects invalid withdrawn metadata", () => {
  const invalidCases = [
    { withdrawn: "deprecated", pattern: /withdrawn must be an object/ },
    { withdrawn: null, pattern: /withdrawn must be an object/ },
    { withdrawn: [], pattern: /withdrawn must be an object/ },
    { withdrawn: {}, pattern: /withdrawn\.reason must be a non-empty string/ },
    { withdrawn: { reason: "   " }, pattern: /withdrawn\.reason must be a non-empty string/ },
    {
      withdrawn: { reason: "Old", extra: true },
      pattern: /withdrawn has unknown field "extra"/,
    },
    {
      withdrawn: { reason: "Old", replacedBy: "" },
      pattern: /withdrawn\.replacedBy must be a valid plugin id/,
    },
    {
      withdrawn: { reason: "Old", replacedBy: "Invalid_ID" },
      pattern: /withdrawn\.replacedBy must be a valid plugin id/,
    },
    {
      withdrawn: { reason: "Old", replacedBy: "example.demo" },
      pattern: /withdrawn\.replacedBy must not reference itself/,
    },
  ]

  for (const { withdrawn, pattern } of invalidCases) {
    assert.throws(() => validatePublicIndex(makePublicIndex({ withdrawn })), pattern)
  }
})

test("validatePluginMetadata defaults missing trust to verified and passes through withdrawn only when present", () => {
  const rawWithoutTrust = makeRawPlugin()
  delete rawWithoutTrust.trust
  const issues1 = []
  const parsed1 = validatePluginMetadata(rawWithoutTrust, "example.demo.json", issues1)
  assert.deepEqual(issues1, [])
  assert.equal(parsed1.trust, "verified")
  assert.equal("withdrawn" in parsed1, false)

  const rawWithWithdrawn = makeRawPlugin({
    trust: "unreviewed",
    withdrawn: { reason: "Deprecated", replacedBy: "example.next" },
  })
  const issues2 = []
  const parsed2 = validatePluginMetadata(rawWithWithdrawn, "example.demo.json", issues2)
  assert.deepEqual(issues2, [])
  assert.equal(parsed2.trust, "unreviewed")
  assert.deepEqual(parsed2.withdrawn, {
    reason: "Deprecated",
    replacedBy: "example.next",
  })
})

test("validatePluginMetadata rejects legacy trust and invalid withdrawn", () => {
  const issues = []
  validatePluginMetadata(
    makeRawPlugin({
      trust: "official",
      withdrawn: { reason: "", replacedBy: "example.demo" },
    }),
    "example.demo.json",
    issues
  )
  assert.ok(issues.some((m) => m.includes("trust must be one of verified, unreviewed")))
  assert.ok(issues.some((m) => m.includes("withdrawn.reason must be a non-empty string")))
  assert.ok(issues.some((m) => m.includes("withdrawn.replacedBy must not reference itself")))
})

test("validatePluginMetadata enforces repository provenance rules independently of trust", () => {
  const reservedIssues = []
  validatePluginMetadata(
    makeRawPlugin({
      id: "orahako.fake",
      trust: "verified",
      repository: "someone/fake-repo",
      versions: [makeRelease("orahako.fake")],
    }),
    "orahako.fake.json",
    reservedIssues
  )
  assert.ok(
    reservedIssues.some((m) => m.includes(`reserved for ${RESERVED_ID_OWNER}`))
  )

  const zipIssues = []
  validatePluginMetadata(
    makeRawPlugin({
      trust: "verified",
      repository: "someone/external-repo",
      versions: [
        makeRelease("example.demo", "1.0.0", {
          sourceZipUrl: "https://github.com/someone/external-repo/releases/download/v1/demo.zip",
        }),
      ],
    }),
    "example.demo.json",
    zipIssues
  )
  assert.ok(zipIssues.some((m) => m.includes('unknown field "sourceZipUrl"')))

  const prereleaseIssues = []
  validatePluginMetadata(
    makeRawPlugin({
      versions: [makeRelease("example.demo", "1.0.2-beta.1")],
    }),
    "example.demo.json",
    prereleaseIssues
  )
  assert.ok(
    prereleaseIssues.some((m) => m.includes("prerelease version 1.0.2-beta.1 is not allowed"))
  )

  const orderIssues = []
  validatePluginMetadata(makeRawPlugin({ order: 1 }), "example.demo.json", orderIssues)
  assert.ok(orderIssues.some((m) => m.includes('unknown field "order"')))
})

test("buildIndex builds current repository plugins cleanly with verified trust and deterministic order", () => {
  const index = buildIndex()
  assert.ok(index.plugins.length > 0)
  let previousKey
  for (const plugin of index.plugins) {
    assert.equal(plugin.trust, "verified")
    assert.equal("withdrawn" in plugin, false)
    assert.match(plugin.repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    const earliest = plugin.versions.reduce(
      (min, release) => (release.publishedAt < min ? release.publishedAt : min),
      plugin.versions[0].publishedAt
    )
    const key = [earliest, plugin.id]
    if (previousKey !== undefined) {
      assert.ok(
        previousKey[0] < key[0] || (previousKey[0] === key[0] && previousKey[1] < key[1]),
        `Expected ${previousKey.join("/")} before ${key.join("/")}`
      )
    }
    previousKey = key
  }
  assert.ok(index.categories.some((c) => c.id === "redshitone" && c.icon === "zap"))
})

test("validatePublicIndex accepts valid categories and rejects malformed categories", () => {
  const valid = makePublicIndex()
  valid.categories = [
    {
      id: "redshitone",
      labels: { zh: "赤石科技", en: "Redshitone Tech" },
      icon: "zap",
    },
  ]
  assert.deepEqual(validatePublicIndex(valid).categories, valid.categories)

  for (const [categories, pattern] of [
    ["not-an-array", /categories must be an array/],
    [[{ id: "Bad_ID", labels: { zh: "坏" } }], /id must be a lowercase slug/],
    [[{ id: "dup", labels: { zh: "1" } }, { id: "dup", labels: { zh: "2" } }], /duplicate category id dup/],
    [[{ id: "empty", labels: {} }], /labels must be a non-empty locale map/],
    [[{ id: "blank", labels: { zh: "   " } }], /labels\.zh must be a non-empty string/],
    [[{ id: "badicon", labels: { zh: "ok" }, icon: "" }], /icon must be a non-empty string/],
    [[{ id: "extra", labels: { zh: "ok" }, order: 1 }], /unknown field "order"/],
  ]) {
    assert.throws(() => validatePublicIndex({ ...makePublicIndex(), categories }), pattern)
  }
})

test("customHosts boolean is validated and enforced on new release archives", () => {
  const validIndex = makePublicIndex({
    versions: [makeRelease("example.demo", "1.0.0", { customHosts: true })],
  })
  assert.equal(validatePublicIndex(validIndex).plugins[0].versions[0].customHosts, true)

  assert.throws(
    () =>
      validatePublicIndex(
        makePublicIndex({
          versions: [makeRelease("example.demo", "1.0.0", { customHosts: "yes" })],
        })
      ),
    /customHosts must be a boolean when present/
  )

  const issues = []
  validatePluginMetadata(
    makeRawPlugin({
      versions: [makeRelease("example.demo", "1.0.0", { customHosts: "yes" })],
    }),
    "example.demo.json",
    issues
  )
  assert.ok(issues.some((m) => m.includes("customHosts must be a boolean when present")))

  const encoder = new TextEncoder()
  const zipBytes = zipSync({
    "manifest.json": encoder.encode(
      JSON.stringify({
        id: "example.demo",
        name: "Demo Plugin",
        version: "1.0.0",
        apiVersion: 1,
        kind: "feature",
        entry: "dist/index.js",
        customHosts: true,
      })
    ),
    "dist/index.js": encoder.encode("export default { apply() {} }\n"),
  })
  const sha256 = crypto.createHash("sha256").update(zipBytes).digest("hex")
  const plugin = makePublicPlugin()
  const releaseMissingCustomHosts = makeRelease("example.demo", "1.0.0", {
    sha256,
    size: zipBytes.byteLength,
  })
  assert.throws(
    () => verifyArchive(zipBytes, plugin, releaseMissingCustomHosts, { strictCustomHosts: true }),
    /manifest customHosts true does not match registry undefined/
  )

  const releaseWithCustomHosts = makeRelease("example.demo", "1.0.0", {
    customHosts: true,
    sha256,
    size: zipBytes.byteLength,
  })
  verifyArchive(zipBytes, plugin, releaseWithCustomHosts, { strictCustomHosts: true })
})

test("source-builder strips secrets from child env and requires frozen lockfiles", () => {
  const sanitized = buildSanitizedEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    HTTPS_PROXY: "http://proxy.local:8080",
    GH_TOKEN: "ghs_secret",
    GITHUB_TOKEN: "ghp_secret",
    R2_ACCESS_KEY_ID: "r2_key",
    R2_SECRET_ACCESS_KEY: "r2_secret",
    REGISTRY_TOKEN: "reg_secret",
    AUTO_MERGE_TOKEN: "auto_secret",
    npm_config_authToken: "npm_secret",
  })

  assert.equal(sanitized.PATH, "/usr/bin")
  assert.equal(sanitized.HOME, "/tmp/home")
  assert.equal(sanitized.HTTPS_PROXY, "http://proxy.local:8080")
  assert.equal(sanitized.npm_config_ignore_scripts, "true")
  for (const forbidden of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "REGISTRY_TOKEN",
    "AUTO_MERGE_TOKEN",
    "npm_config_authToken",
  ]) {
    assert.equal(forbidden in sanitized, false)
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orahako-builder-test-"))
  try {
    const noDepsDir = path.join(tmpDir, "no-deps")
    fs.mkdirSync(noDepsDir)
    fs.writeFileSync(path.join(noDepsDir, "package.json"), JSON.stringify({ name: "zero-deps" }))
    assert.equal(resolveDependencyInstallPlan(noDepsDir, noDepsDir, "zero-deps"), null)

    const missingLockDir = path.join(tmpDir, "missing-lock")
    fs.mkdirSync(missingLockDir)
    fs.writeFileSync(
      path.join(missingLockDir, "package.json"),
      JSON.stringify({ name: "needs-lock", dependencies: { "lucide-react": "^1.0.0" } })
    )
    assert.throws(
      () => resolveDependencyInstallPlan(missingLockDir, missingLockDir, "needs-lock"),
      /missing pnpm-lock\.yaml or package-lock\.json/
    )

    const pnpmLockDir = path.join(tmpDir, "pnpm-locked")
    fs.mkdirSync(pnpmLockDir)
    fs.writeFileSync(path.join(pnpmLockDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    assert.deepEqual(resolveDependencyInstallPlan(pnpmLockDir, pnpmLockDir, "pnpm-locked"), {
      cmd: "pnpm",
      args: [
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--config.minimum-release-age-exclude=@orahako/*",
      ],
      cwd: pnpmLockDir,
    })

    const npmLockDir = path.join(tmpDir, "npm-locked")
    fs.mkdirSync(npmLockDir)
    fs.writeFileSync(path.join(npmLockDir, "package-lock.json"), "{}\n")
    assert.deepEqual(resolveDependencyInstallPlan(npmLockDir, npmLockDir, "npm-locked"), {
      cmd: "npm",
      args: ["ci", "--ignore-scripts"],
      cwd: npmLockDir,
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("validatePluginMetadata preserves declared platform targets without expansion", () => {
  for (const platforms of [["*"], ["native"], ["web", "native"], ["android"], ["harmony"]]) {
    const issues = []
    const validated = validatePluginMetadata(
      makeRawPlugin({ versions: [makeRelease("example.demo", "1.0.0", { platforms })] }),
      "example.demo.json",
      issues
    )
    assert.deepEqual(issues, [])
    assert.deepEqual(validated.versions[0].platforms, platforms)
  }
})
