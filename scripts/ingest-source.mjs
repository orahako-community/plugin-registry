import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { fileURLToPath } from "node:url"
import { isNonEmptyString, reportError } from "./lib/rules.mjs"
import { buildPluginArchiveFromSource } from "./lib/source-builder.mjs"

const INGEST_SCRIPT = fileURLToPath(new URL("./ingest.mjs", import.meta.url))

const USAGE = `Usage: pnpm run ingest:source --repository <owner/repo> --ref <commit-or-tag> [options]

Build an API v1 plugin from a pinned GitHub source ref using @orahako/cli,
canonicalize the ZIP for deterministic SHA-256, and update plugins/<id>.json
without committing any binary ZIP to Git.

Options:
  --repository <owner/repo>  GitHub repository slug (required)
  --ref <commit-or-tag>      Pinned commit SHA or tag (required)
  --source-path <path>       Plugin directory inside repository (optional)
  --changelog <text>         Release note for this version
  --platforms <a,b>          Comma-separated platforms (e.g. *, web, native, web,native)
  --homepage <url>           HTTPS homepage URL (defaults to repository URL)
  --trust <level>            verified | unreviewed (new plugin; default: verified)
  --categories <a,b>         Comma-separated categories (new plugin)
  --dry-run                  Validate without writing plugins/<id>.json
  -h, --help                 Show this help message
`

function main() {
  const normalized = process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2)
  const { values } = parseArgs({
    args: normalized,
    options: {
      repository: { type: "string" },
      ref: { type: "string" },
      "source-path": { type: "string" },
      changelog: { type: "string" },
      platforms: { type: "string" },
      homepage: { type: "string" },
      trust: { type: "string" },
      author: { type: "string" },
      categories: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (values.help) {
    console.log(USAGE)
    return
  }
  if (!isNonEmptyString(values.repository) || !isNonEmptyString(values.ref)) {
    throw new Error(`--repository and --ref are required.\n\n${USAGE}`)
  }

  const bytes = buildPluginArchiveFromSource({
    repository: values.repository,
    sourceRef: values.ref,
    sourcePath: values["source-path"],
    label: `${values.repository}@${values.ref}`,
  })

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orahako-ingest-src-"))
  try {
    const zipPath = path.join(tmpDir, "plugin.zip")
    fs.writeFileSync(zipPath, bytes)
    const args = [
      INGEST_SCRIPT,
      zipPath,
      "--repository",
      values.repository,
      "--source-ref",
      values.ref,
    ]
    if (values["source-path"]) args.push("--source-path", values["source-path"])
    if (values.changelog) args.push("--changelog", values.changelog)
    if (values.platforms) args.push("--platforms", values.platforms)
    if (values.homepage) args.push("--homepage", values.homepage)
    if (values.trust) args.push("--trust", values.trust)
    if (values.author) args.push("--author", values.author)
    if (values.categories) args.push("--categories", values.categories)
    if (values["dry-run"]) args.push("--dry-run")

    execFileSync(process.execPath, args, { stdio: "inherit" })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

try {
  main()
} catch (error) {
  reportError(error)
}
