# kvdiff Pages

From the project root, run `npm ci --ignore-scripts` with Node 24 or newer, then `npm run build:site`. The static output in `dist/site` works from the project subdirectory on GitHub Pages. The npm package includes only the CLI, its source map, the local UI and package documentation. Check the file list with `npm pack --dry-run` after building both targets.

The build uses the synthetic CLI sessions to check the expected MCP and Gemini offsets. The browser bundle includes the shared byte comparison, JSON path and tool sorting code. Its small UTF-8 adapter covers the operations used by these modules. The page never needs a provider key. Use sanitized samples even on a local machine.

The H.264 review cuts, WebVTT tracks and posters live in `films/` on the Pages branch. Preserve that directory when copying a new build. Include the six files from the matching release for a complete preview. Test through a local web server so video captions have a regular same-origin URL. The page also has transcripts.

Before publishing, check that the two-tool example reports byte 66, MCP reports 1,670 and Gemini reports 94. Check sorting and reset, keyboard controls, invalid JSON recovery, non-ASCII offsets, captions and a missing video followed by retry. Compare the version on the page to the released CLI. The static browser example never runs a provider or measures a real cache hit.
