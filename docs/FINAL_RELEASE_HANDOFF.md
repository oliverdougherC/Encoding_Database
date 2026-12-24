# EncodingDB 1.3.0-rc.11 release handoff

[Download a client](https://encodingdb.platinumlabs.dev/run) · [Prerelease notes and checksums](https://github.com/oliverdougherC/Encoding_Database/releases/tag/1.3.0-rc.11) · [Public download verification](collection-readiness/release-20261224/publication.json)

The three public downloads and the Windows console test build came from [one clean revision](https://github.com/oliverdougherC/Encoding_Database/commit/562eae8b6e486aecd83c2d9e98830a05763e222b). The separate website update selects the published downloads. Protocol `7.1`, measurement identity `client/0.3.9`, the frozen suite and VMAF model are unchanged. Saved campaigns use the same identity.

## What was verified

The [native build and test run](https://github.com/oliverdougherC/Encoding_Database/actions/runs/51540845581) covered all three platforms. The client suite reported 761 passes and seven skips. The Windows regression suite passed 118 tests. The API passed 306 tests and the frontend passed 102. [Release preflight](https://github.com/oliverdougherC/Encoding_Database/actions/runs/51540845516) and [dependency audits](https://github.com/oliverdougherC/Encoding_Database/actions/runs/51540845471) also passed.

| Package | Checks | Limits |
| --- | --- | --- |
| Windows x86-64 | Hosted GUI launch, preparation cancellation, completion, stop and close during encoding. Seven-clip console campaign. Independent Windows 11 console measurement. | Unsigned. On one Windows 11 host the console needed a private temporary folder. The release notes document a per-launch option. Long telemetry labels can clip at 1024×768. |
| Apple Silicon | Packaged CLI measurement, read-only DMG mount and embedded executable hash check. | macOS 27 or later. Ad-hoc signature. No notarization or physical Mac first-launch test. |
| Ubuntu 24.04 x86-64 | Native measurement and independent launch of the extracted archive with bundled media tools. | Unsigned. Other distributions remain unverified. |

The first Linux candidate included a library from Ubuntu 26.04 that failed before measurement on Ubuntu 24.04. The release build uses the [pinned Ubuntu 24.04 runner](https://github.com/oliverdougherC/Encoding_Database/pull/30). The independent Ubuntu and Windows 11 software runs each saved four measurements locally with zero invalid results, queued uploads or terminal failures.

These tests used software encoders with submissions disabled. The [rc.10 production submission and replay evidence](collection-readiness/release-20261005/README.md) and [previous handoff](https://github.com/oliverdougherC/Encoding_Database/blob/562eae8b6e486aecd83c2d9e98830a05763e222b/docs/FINAL_RELEASE_HANDOFF.md) apply to the prior release. Hardware encoding and fresh production contribution tests remain outside the rc.11 evidence.

## Deployment and recovery

Each public file was downloaded anonymously over HTTPS and compared with its native build by size and SHA-256. To enable these downloads, set `COLLECTION_DOWNLOAD_BASE` to `https://github.com/oliverdougherC/Encoding_Database/releases/download/1.3.0-rc.11` on the matching frontend. A missing or mismatched value disables the primary links.

Check all three links and checksums on `/run`, then run `scripts/production_smoke.sh` against the public site, including `/health/v7-evidence`. For rollback, restore the previous frontend image and its matching rc.10 download base together. This download change requires no database migration.

## Remaining work

PL is provisional. The [PL evidence packet](collection-readiness/pl-20261004/README.md) records the outstanding calibration and holdout work. See the [activation procedure](PL_V7_PRODUCTION_ACTIVATION.md) before changing score availability.

Scheduled production backups, restore checks and failure alerts remain open. The [prior recovery exercise](collection-readiness/release-20261005/operations.json) documents a point-in-time restore.
