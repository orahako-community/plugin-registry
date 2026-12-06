## Summary

- Plugin ID:
- Version (`MAJOR.MINOR.PATCH`):
- Source repository & pinned `sourceRef`:

## Checklist

- [ ] Built/updated metadata via `pnpm run ingest:source` with a pinned commit SHA or tag (no `.zip` binaries committed)
- [ ] Release uses a stable SemVer (`MAJOR.MINOR.PATCH`) matching `manifest.json`, with `minAppVersion`, `hosts`, and `nativeCapabilities` accurately declared
- [ ] Plugin stays within the [public SDK contract](https://github.com/Youwenqwq/orahako/blob/main/packages/core/sdk/README.md) and does not cross host boundaries (private globals/storage, host-owned DOM patches, or undeclared native plugins); missing host capabilities were requested in [`Youwenqwq/orahako`](https://github.com/Youwenqwq/orahako/issues/new?template=plugin-capability-request.yml) instead of shipping workarounds
