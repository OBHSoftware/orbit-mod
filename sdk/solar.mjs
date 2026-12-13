// The Solar API from a script. Find an operation with `node search.mjs <words>`, then call it:
//   import { api, get } from "./solar.mjs";
//   await api("POST /api/projects/{id}/sprints?op=add", { id: projectId, sprintId, body: { issueIds: [issueId] } });
//   await get(`/api/issues/${id}`);
// Path params fill `{x}`, every other param goes in the query string, `body` is sent as JSON.
//
// Env: SOLAR_URL (default https://app.projectsolar.space), and one of
//   SOLAR_AGENT_TOKEN  a scoped agent JWT, used as is;
//   SOLAR_TOKEN        an Orbit worker (orb_…) or MCP token, swapped for a 15-minute agent JWT;
//   SOLAR_TOKEN_FILE   a file holding that token.
import fs from "node:fs";

const BASE = (process.env.SOLAR_URL || "https://app.projectsolar.space").replace(/\/$/, "");
let jwt = process.env.SOLAR_AGENT_TOKEN || null, expires = jwt ? Infinity : 0;

const longLived = () => process.env.SOLAR_TOKEN || (process.env.SOLAR_TOKEN_FILE && fs.readFileSync(process.env.SOLAR_TOKEN_FILE, "utf8").trim());

async function token(renew = false) {
  if (jwt && !renew && Date.now() < expires) return jwt;
  const raw = longLived();
  if (!raw) throw new Error("No Solar token: set SOLAR_AGENT_TOKEN, SOLAR_TOKEN or SOLAR_TOKEN_FILE");
  const r = await fetch(`${BASE}/api/orbit?op=agent-token`, { method: "POST", headers: { authorization: `Bearer ${raw}` } });
  if (!r.ok) throw new Error(`Solar refused the token (${r.status})`);
  const x = await r.json();
  jwt = x.token;
  expires = Date.now() + (x.expiresIn - 60) * 1000;
  return jwt;
}

export async function request(method, path, { query, body } = {}) {
  const u = new URL(path, BASE);
  for (const [k, v] of Object.entries(query ?? {})) if (v != null) u.searchParams.set(k, String(v));
  const send = async (t) => fetch(u, {
    method,
    headers: { authorization: `Bearer ${t}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let r = await send(await token());
  // An exchanged JWT that expired early: swap once more and retry.
  if (r.status === 401 && longLived()) r = await send(await token(true));
  const text = await r.text();
  let data = text;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!r.ok) throw new Error(`${method} ${u.pathname}${u.search} → ${r.status} ${data?.message ?? text}`);
  return data;
}

/** Call an operation by its key from search.mjs, e.g. api("PATCH /api/issues/{id}/operations?op=move", { id, body }). */
export function api(op, { body, ...params } = {}) {
  const [method, key] = op.trim().split(/\s+/);
  if (!key) throw new Error(`Expected "METHOD /api/path", got "${op}"`);
  const [template, discriminator] = key.split("?");
  const query = Object.fromEntries(new URLSearchParams(discriminator ?? ""));
  const path = template.replace(/\{(\w+)\}/g, (_, name) => {
    if (params[name] == null) throw new Error(`${op}: missing path param ${name}`);
    const v = params[name];
    delete params[name];
    return encodeURIComponent(v);
  });
  return request(method.toUpperCase(), path, { query: { ...query, ...params }, body });
}

export const get = (path, query) => request("GET", path, { query });
export const post = (path, body, query) => request("POST", path, { body, query });
export const put = (path, body, query) => request("PUT", path, { body, query });
export const patch = (path, body, query) => request("PATCH", path, { body, query });
export const del = (path, query) => request("DELETE", path, { query });
