// Build only the synthetic fixture and the browser-friendly modules used by the page.
import { build } from "esbuild";
import { existsSync, readFileSync, mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const out = resolve("dist/site");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
mkdirSync(out, { recursive: true });
await build({ entryPoints: ["src/demo/fixture.ts"], platform: "node", format: "esm",
  outfile: "dist/site-fixture.mjs", bundle: true });
const { seedDemoSession } = await import(pathToFileURL(resolve("dist/site-fixture.mjs")));
const turns = new Map();
seedDemoSession({
  createSession() {},
  recordTurn(turn) { turns.set(turn.provider + turn.turnIndex, turn); },
  getLastTurn(id) { return [...turns.values()].findLast(t => t.sessionId === id) ?? null; }
});
const cases = {};
for (const [provider, i, offset] of [["anthropic", 14, 1670], ["gemini", 4, 94]]) {
  const before = turns.get(provider + (i - 1)), after = turns.get(provider + i);
  assert.equal(after.diagnosis.byteOffset, offset);
  cases[provider] = [before.rawRequestBody, after.rawRequestBody, {
    reads: after.usage.cacheReadTokens, estimate: after.diagnosis.wastedUsd,
  }];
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
