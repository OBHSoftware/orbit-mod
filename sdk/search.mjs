#!/usr/bin/env node
// `node search.mjs <words…>`: the Solar API operations that match, best first, from index.json (generated from
// the OpenAPI contract by tasks/generate-openapi.mjs). Each line starts with the key solar.mjs's api() takes:
//   POST /api/projects/{id}/sprints?op=add ?sprintId? — Sprints — body {issueIds?, …} → {…}
// `{x}` are path params, `?x` query params (`x?` optional), then the tag, the JSON body and the returned fields.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const INDEX = JSON.parse(fs.readFileSync(new URL("./index.json", import.meta.url), "utf8"));
// The UI's words for the API's names.
const ALIASES = { ticket: ["issue"], release: ["sprint"], move: ["move", "add"], article: ["kb"], doc: ["kb"], knowledge: ["kb"], member: ["member", "user"] };

const tokens = (text) => text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const stem = (w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);

export function search(words, limit = 8) {
  const wanted = words.flatMap(tokens).map(stem).map((w) => [w, ...(ALIASES[w] ?? [])]);
  return INDEX.map((line, i) => {
    const [key, ...rest] = line.split(" — ");
    const head = tokens(key), tail = tokens(rest.join(" "));
    // A word in the method/path counts double a word only in the tag, body or returned fields.
    const score = wanted.reduce((sum, forms) => sum + (forms.some((f) => head.some((t) => t.startsWith(f))) ? 2 : forms.some((f) => tail.some((t) => t.startsWith(f))) ? 1 : 0), 0);
    return { line, score, i };
  }).filter((h) => h.score).sort((a, b) => b.score - a.score || a.i - b.i).slice(0, limit).map((h) => h.line);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const words = process.argv.slice(2);
  if (!words.length) { console.error("usage: node search.mjs <words…>   e.g. node search.mjs move ticket release"); process.exit(2); }
  const hits = search(words);
  console.log(hits.length ? hits.join("\n") : "No matching operation. Try other words (ticket/issue, release/sprint, kb/article).");
}
