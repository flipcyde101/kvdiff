# Changelog

All notable changes to kvdiff are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-11-29

### Fixed
- Wrap mode keeps provider destinations inherited from the environment instead of overwriting them (#6, thanks @blucca).
- Wrap mode keeps an inherited Gemini relay (`GOOGLE_GEMINI_BASE_URL`, then `GEMINI_API_BASE_URL`), with `--upstream-gemini` taking priority (#7).

### Changed
- README adds the problem statement, recorded demo output and install options.
- Node typings aligned with Node 24 (#8); dev dependencies and CI actions updated (#1, #2, #3, #4, #10, #11).
- Addressed HOL scanner findings.
- CLI help, diagnosis summaries, the session summary and the UI no longer use em dashes; empty locator values show "n/a".

### Added
- `SECURITY.md`, this changelog and a launch post draft (`docs/launch-draft.md`).

## [0.1.0] - 2026-11-21

First public release.

### Added
- Local proxy for Anthropic, OpenAI, Google Gemini / Antigravity and OpenAI-compatible local servers (`llama.cpp`, vLLM).
- Byte-level longest-common-prefix diff between consecutive requests, mapped to a JSON path.
- Break classification: `TOOL_REORDER`, `TOOL_MUTATED`, `VOLATILE_SYSTEM`, `TTL_EXPIRED`, `MODEL_CHANGED`, `PREFIX_TOO_SHORT`, with an estimate of wasted cost.
- Wrap mode (`kvdiff -- <agent>`), standalone `serve` and `ui` modes, and a localhost waterfall UI.
- Opt-in `--heal`: deterministic tool and schema ordering. Without it, requests are forwarded unmodified.
- Local storage in `node:sqlite` with no native addons.
- `kvdiff --demo`: seeded sessions that need no API keys.

[Unreleased]: https://github.com/flipcyde101/kvdiff/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/flipcyde101/kvdiff/releases/tag/v0.1.1
[0.1.0]: https://github.com/flipcyde101/kvdiff/releases/tag/v0.1.0
