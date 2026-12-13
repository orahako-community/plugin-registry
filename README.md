# Orahako Plugin Registry

Curated metadata and automated immutable distribution for the Orahako community
plugin marketplace. Clients read a compact index from the Orahako EdgeOne API
with automatic fallback to GitHub Raw. Every merge to `main` publishes immutable
ZIP archives to **GitHub Immutable Releases** and **Cloudflare R2**
(`https://orahako-cdn.uwen.me/plugins/<id>/<version>.zip`), then synchronizes the
compact index to EdgeOne KV. Binary `.zip` files are never committed to `main`.

Plugin sources live in their maintainers' own public GitHub repositories. All
repositories follow the same declarative source-build pipeline: Registry CI
clones each pinned `sourceRef`, builds a deterministic ZIP via `@orahako/cli`,
and verifies its SHA-256 and permissions before publishing.

## Distribution contract

The committed `main` branch is the release channel:

```text
plugins/<plugin-id>.json             Curated display and release metadata (no binary ZIPs)
archived/<plugin-id>.json            Hidden plugin metadata excluded from the index
bundles.json                         Curated school bundles
categories.json                      Curated marketplace category definitions and translations
scripts/generate.mjs                 Generate gitignored dist/plugins.json offline
scripts/sync-index.mjs               Publish a compact index to EdgeOne KV
scripts/ingest.mjs                   Ingest a built ZIP into metadata (without committing ZIP)
scripts/ingest-source.mjs            Build from pinned GitHub sourceRef via pinned @orahako/cli
scripts/prepare-artifacts.mjs        Stage missing release archives in an unprivileged build step
scripts/publish-artifacts.mjs        Publish staged/mirrored releases to Immutable Releases + R2
scripts/validate-artifacts.mjs       Rebuild/verify release archives & generate PR audit summary
```

Public URLs are:

```text
index:    https://orahako.welain.com/api/plugins
mirror:   https://raw.githubusercontent.com/orahako-community/plugin-registry/index/plugins.json
ZIP (R2): https://orahako-cdn.uwen.me/plugins/<id>/<version>.zip
Archive:  https://github.com/orahako-community/plugin-registry/releases/download/<id>@<version>/<id>-<version>.zip
```

`zipUrl` points to Cloudflare R2 (served with `Access-Control-Allow-Origin: *`
and `Cache-Control: public, max-age=31536000, immutable`). Every release is also
archived as a GitHub Immutable Release for public auditability and disaster
recovery.

Moving metadata into `archived/` hides a plugin from the generated marketplace
index without deleting its immutable, already published ZIP assets.

All plugins target **API v1** with SemVer releases starting at **1.0.0**.

## Plugin metadata

Every `plugins/<id>.json` contains public display data, release entries, and
registry-internal provenance (`sourcePath`, `sourceRef`).
The generator strips internal fields from the public index while keeping
`repository`, `trust` (`"verified"` or `"unreviewed"`, defaulting to `"verified"`),
and optional `withdrawn` metadata.

Trust & provenance rules:
- `trust` is either `"verified"` (default for reviewed registry entries) or
  `"unreviewed"`.
- Every plugin must declare a GitHub `repository` (`owner/repo`) and an
  absolute HTTPS `homepage`; `sourcePath` is optional for monorepos.
- The `orahako.*` ID prefix is reserved for `Youwenqwq/orahako-plugins`.
- All new releases must provide `sourceRef` (pinned commit SHA or tag) so
  Registry CI can reproducibly build and verify the archive from source.
- Optional `withdrawn` marks a plugin as soft-withdrawn without breaking
  installed clients: `{ "reason": "<non-empty>", "replacedBy"?: "<plugin-id>" }`
  (`replacedBy` must be a valid plugin ID different from the plugin's own `id`).

Public plugin fields:

| Field | Notes |
| --- | --- |
| `id` | Lowercase DNS-like plugin ID; matches the file name |
| `name`, `summary`, `author` | Non-empty marketplace display strings |
| `trust` | `"verified"` or `"unreviewed"` (default `"verified"`) |
| `withdrawn` | Optional soft-withdrawal `{ reason, replacedBy? }` |
| `repository` | GitHub `owner/repo` slug for source code and issue reporting |
| `homepage` | Absolute HTTPS URL |
| `icon` | Optional safe package-relative path |
| `categories` | Non-empty string array |
| `versions` | Releases, newest first |

Release fields:

| Field | Notes |
| --- | --- |
| `version` | Stable SemVer (`MAJOR.MINOR.PATCH`), matching the ZIP manifest (prereleases are rejected) |
| `apiVersion` | Must be `1` |
| `minAppVersion` | Optional minimum app SemVer |
| `nativeCapabilities` | Optional unique versioned capability IDs |
| `hosts` | Optional unique lowercase external hostnames |
| `customHosts` | Optional boolean (`true` when connecting to user-configured external servers) |
| `inject`, `provides` | Optional unique root service names |
| `requires` | Optional plugin ID to SemVer range map |
| `platforms` | Non-empty unique subset of `*`, `web`, `native`, `android`, `harmony`, `ios`, `desktop` (use `["*"]` for cross-platform releases) |
| `formFactors` | Optional subset of `desktop` and `mobile` |
| `zipUrl` | Cloudflare R2 URL (`https://orahako-cdn.uwen.me/plugins/<id>/<version>.zip`) |
| `sha256`, `size` | Exact SHA-256 and byte size of the release ZIP |
| `publishedAt` | ISO-8601 UTC timestamp |
| `changelog` | Optional non-empty release note |

`inject`, `provides`, `requires`, `nativeCapabilities`, `hosts`, and `customHosts`
must match the ZIP manifest. Source builds require a frozen lockfile
(`pnpm-lock.yaml` or `package-lock.json`) when dependencies are declared, run
installs with `--ignore-scripts` and a minimal sanitized environment, and pack
exclusively with the registry's pinned `@orahako/cli`.

Versioning convention:
- The registry only accepts stable SemVer releases (`MAJOR.MINOR.PATCH`); prerelease
  identifiers (such as `1.0.2-beta.1`) are rejected by CI.
- For internal iterations and sideload testing, use SemVer prereleases in your source
  repository, then cut a stable release when submitting to the registry.
- If a submission skips intermediate version numbers (e.g. `1.0.1` → `1.0.4`), summarize
  all user-visible changes since the previous registry release in `changelog`.

## Adding or updating a plugin

> **Direct pushes to `main` are prohibited.** All plugin additions and updates
> must go through a Pull Request validated by CI.

Submitted plugins must follow the public
[Orahako SDK contract](https://github.com/Youwenqwq/orahako/blob/main/packages/core/sdk/README.md)
without relying on host-private globals, internal storage keys, host-owned DOM
patches, or undeclared native plugins. If a plugin needs a missing host
extension point, [open a capability request](https://github.com/Youwenqwq/orahako/issues/new?template=plugin-capability-request.yml)
in `Youwenqwq/orahako` instead of shipping a boundary-crossing workaround.

### Option 1: Pull Request (any community repository)

1. Create a feature branch from `main`.
2. Run `pnpm run ingest:source` pointing to a pinned commit SHA or tag in your
   public GitHub repository:

   ```sh
   pnpm run ingest:source \
     --repository owner/repo \
     --ref <commit-sha-or-tag> \
     --source-path plugins/my-plugin \
     --changelog "Release notes"
   ```

   (Maintainers can also trigger `Ingest Plugin Release` via `workflow_dispatch`
   with `repository` + `source_ref`.)
3. Open a Pull Request. CI rebuilds from `sourceRef`, verifies the manifest and
   SHA-256, checks immutability, and posts a permission diff audit summary
   (`hosts`, `inject`, `provides`, `nativeCapabilities`).
4. Once reviewed and merged to `main`, `registry.yml` publishes the ZIP to
   GitHub Immutable Releases + Cloudflare R2 and syncs the index to EdgeOne KV.

### Option 2: Automated `repository_dispatch` (authorized maintainer repos)

Repositories holding a registry dispatch token can emit a `plugin-release`
`repository_dispatch` event with `{ repository, tag, source_path, changelog?, platforms? }`.
`ingest-plugin.yml` builds from source, opens a metadata PR, and enables squash
auto-merge once the required `verify` check passes.

### Required GitHub Actions Secrets (`orahako-community/plugin-registry`)

- `AUTO_MERGE_TOKEN` — Fine-grained PAT (`Contents: Read & write`, `Pull requests: Read & write`) used by `ingest-plugin.yml` to open PRs that trigger `verify` and auto-merge `repository_dispatch` releases
- `REGISTRY_TOKEN` — Bearer token for EdgeOne `PUT /api/plugins`
- `R2_ENDPOINT` — e.g. `https://<account-id>.r2.cloudflarestorage.com` (or with `/<bucket>`)
- `R2_BUCKET` — R2 bucket name (e.g. `orahako`; optional if embedded in `R2_ENDPOINT`)
- `R2_ACCESS_KEY_ID` — Cloudflare R2 S3 API Access Key ID
- `R2_SECRET_ACCESS_KEY` — Cloudflare R2 S3 API Secret Access Key

A published `<id>@<version>` is immutable: never replace its ZIP or edit its
URL, hash, size, `minAppVersion`, or publication timestamp. CI enforces
immutability on every PR. Bump the plugin version for changed code.

## Commands

Requires Node.js 24+ and pnpm:

```bash
pnpm install
pnpm run test                                               # run registry schema and metadata unit tests
pnpm run ingest:source --repository owner/repo --ref <sha>  # build from pinned source & update metadata
pnpm run generate                                           # validate metadata and write dist/plugins.json
pnpm run validate                                           # rebuild/verify release archives against metadata
pnpm run check:immutable                                    # verify published releases remain immutable
pnpm run prepare:artifacts                                  # stage missing release archives locally (no secrets)
pnpm run publish:artifacts                                  # publish staged/mirrored archives to GitHub Releases + R2
REGISTRY_TOKEN=... pnpm run sync:index                      # publish compact JSON to EdgeOne KV
```

## CI

- **Pull Requests (`registry.yml` → `verify`)**: runs with `persist-credentials: false`
  and no publish secrets; generates the index, enforces release immutability,
  rebuilds changed releases from `sourceRef` to verify manifests and SHA-256, and
  posts a permission diff audit comment (`hosts`, `customHosts`, `inject`,
  `provides`, `nativeCapabilities`).
- **Push to `main` (`registry.yml` → `verify` → `publish-index`)**: `verify` stages
  any missing release archives in an unprivileged job without R2 or write tokens
  and uploads them as workflow artifacts; `publish-index` downloads and verifies
  the staged archives (never executing plugin source code), publishes to GitHub
  Immutable Releases + Cloudflare R2, updates `plugins.json` on the `index`
  branch, and syncs the compact index to EdgeOne KV (payload cap 256 KiB;
  `REGISTRY_SYNC_URL` overrides the endpoint).
