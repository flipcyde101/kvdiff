// Build only the synthetic fixture and the browser-friendly modules used by the page.
import { build } from "esbuild";
import { existsSync, readFileSync, mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const out = resolve("dist/site");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
mkdirSync(out, { recursive: true });
await build({
  stdin: { resolveDir: process.cwd(), contents: `
    export { seedDemoSession } from "./src/demo/fixture.ts";
    export { KvStore } from "./src/store.ts";
    export { buildShareModel, renderMarkdown } from "./src/report/share.ts";
  ` },
  platform: "node", format: "esm", outfile: "dist/site-fixture.mjs", bundle: true,
});
const { seedDemoSession, KvStore, buildShareModel, renderMarkdown } =
  await import(pathToFileURL(resolve("dist/site-fixture.mjs")));
const cases = {};
const store = new KvStore(":memory:");
try {
  const mcp = seedDemoSession(store);
  for (const [id, i, kind, offset] of [
    [mcp, 14, "TOOL_REORDER", 1670],
    ["demo-antigravity-gemini", 4, "VOLATILE_SYSTEM", 94],
  ]) {
    const turns = store.getSessionTurns(id);
    const before = turns.find(t => t.turnIndex === i - 1), after = turns.find(t => t.turnIndex === i);
    assert.equal(after.diagnosis.kind, kind);
    assert.equal(after.diagnosis.byteOffset, offset);
    cases[after.provider] = [before.rawRequestBody, after.rawRequestBody, {
      reads: after.usage.cacheReadTokens, estimate: after.diagnosis.wastedUsd,
    }];
  }
  const { summary: session, turns } = store.getSessionSnapshot(mcp);
  const model = buildShareModel({ session, turns }, { version, includeExcerpts: false });
  assert.equal(model.redacted, true);
  assert.equal(model.excerptCount, 0);
  // A simulated run has no real calendar date. Keep repeated builds identical.
  const report = renderMarkdown({ ...model, day: null });
  assert.match(report, /Tool order changed/);
  assert.doesNotMatch(report, /checkout-service|checkout-refactor|expert TypeScript systems engineer/);
  writeFileSync(out + "/sample-report.txt", "Synthetic MCP session · simulated usage and costs\n\n" + report);
} finally {
  store.close();
}
await build({ entryPoints: ["demo/site/lab.js"], platform: "browser", target: "es2022",
  outfile: out + "/lab.js", format: "iife", bundle: true, minify: true,
  inject: ["demo/site/bytes.js"], define: { FIXTURES: JSON.stringify(cases) } });
writeFileSync(out + "/index.html", readFileSync("demo/site/index.html","utf8").replaceAll("@VERSION@", version));
writeFileSync(out + "/.nojekyll", "");
for (const name of ["site.css","cydework.css","plates.webp"]) copyFileSync("demo/site/" + name, out + "/" + name);
for (const name of ["mark.svg","Onest-Variable.ttf","Onest-OFL.txt","atrium.webp"]) {
  const target = out + "/" + name, content = readFileSync("ui/public/assets/brand/" + name);
  // Preview applications on Windows may temporarily hold the font open.
  if (!existsSync(target) || !readFileSync(target).equals(content)) writeFileSync(target,content);
}
for (const name of ["cache-ci.mjs","cache-audit.jsonl"]) copyFileSync("demo/" + name, out + "/" + name);
console.log("Built static page in dist/site. Keep the separately versioned films/ directory on gh-pages.");
