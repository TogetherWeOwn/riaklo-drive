# Riaklo Drive

Riaklo Drive is the file storage app of the Riaklo suite at drive.riaklo.com: a SvelteKit web Worker in `web/` in front of a private Rust storage Worker in `workers/api/`, with file bodies in Kofra storage, a telemetry Tail Worker, a reliability watch, and the shared suite account, billing and web shell from TogetherWeOwn/riaklo.

## Documentation

- [Release runbook](./docs/operations/03_release.md)
- [Production release and rollback](./docs/operations/production-release.md)
- [Preview and test sites](./docs/operations/drive-preview.md)
- [Abuse response](./docs/operations/drive-abuse-runbook.md)
- [Reliability watch](./docs/operations/drive-reliability.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/TogetherWeOwn/riaklo-drive/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

Copyright (c) 2026 TWO Gaming LLC. All rights reserved. No licence is granted to use, copy, modify, or distribute the source code; see [LICENSE](./LICENSE).

## Trademarks

The **Riaklo Drive** name, wordmark, logos, and application icons belong to TWO Gaming LLC. Do not use them in a way that suggests official status, sponsorship, or affiliation. For permission requests or to report impersonation, contact [legal@two.gg](mailto:legal@two.gg).
