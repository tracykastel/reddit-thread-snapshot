#!/usr/bin/env node
/**
 * reddit-thread-snapshot — fetch a Reddit thread's public comments and
 * save them as JSON. Read-only personal tool. Manual runs only.
 *
 * Usage:
 *   node index.mjs <thread-id-or-url>
 *   node index.mjs <thread-id-or-url> --out comments.json
 *
 * Examples:
 *   node index.mjs abc123
 *   node index.mjs https://www.reddit.com/r/example/comments/abc123/title --out out.json
 *
 * Env (all optional):
 *   REDDIT_USER_AGENT   custom UA, e.g. "node:my-tool:v1 (by /u/yourname)"
 *
 * Compliance:
 *   - Read-only. No submitting, voting, commenting, replying, or DMing.
 *   - Polite rate limit (~1 request per 1.5s, well under reddit's anon cap).
 *   - Honors a single Reddit-compliant UA string per their API guide.
 */

import { writeFile } from "node:fs/promises";

const PACE_MS = 1500;
const MAX_MORE_BATCHES = 5;

const UA =
  process.env.REDDIT_USER_AGENT ||
  "node:reddit-thread-snapshot:v1.0 (personal tool)";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function decodeEntities(s) {
  if (typeof s !== "string") return s;
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ");
}

async function fetchJson(url) {
  const resp = await fetch(url, {
    headers: { "User-Agent": UA, "Accept": "application/json" },
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return JSON.parse(await resp.text());
}

function walkListing(listing, out, mores) {
  if (!listing || listing.kind !== "Listing") return;
  const children = Array.isArray(listing.data?.children) ? listing.data.children : [];
  for (const child of children) {
    if (child.kind === "t1") {
      out.push(child.data);
      if (child.data.replies && child.data.replies.kind === "Listing") {
        walkListing(child.data.replies, out, mores);
      }
    } else if (child.kind === "more") {
      mores.push(child.data);
    }
  }
}

function flatten(comment) {
  return {
    id: comment.id,
    author:
      comment.author && comment.author !== "[deleted]" ? comment.author : null,
    body: decodeEntities(comment.body || ""),
    score: typeof comment.score === "number" ? comment.score : null,
    createdAt: comment.created_utc
      ? new Date(comment.created_utc * 1000).toISOString()
      : null,
    permalink: comment.permalink
      ? `https://www.reddit.com${comment.permalink}`
      : null,
    parentId: typeof comment.parent_id === "string" ? comment.parent_id : null,
  };
}

function parseThreadArg(input) {
  if (!input) return null;
  const urlMatch = input.match(/\/comments\/([a-z0-9]+)/i);
  if (urlMatch) return urlMatch[1];
  if (/^[a-z0-9]+$/i.test(input)) return input;
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const threadId = parseThreadArg(args[0]);
  if (!threadId) {
    console.error("Usage: node index.mjs <thread-id-or-url> [--out file.json]");
    console.error("Example: node index.mjs https://www.reddit.com/r/<sub>/comments/<id>/<slug>");
    process.exit(1);
  }

  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;

  console.log(`[snapshot] thread=${threadId} ua="${UA}"`);

  const url = `https://www.reddit.com/comments/${threadId}.json?limit=500&depth=10`;
  const json = await fetchJson(url);
  if (!Array.isArray(json) || json.length < 2) {
    throw new Error("Unexpected response shape from reddit");
  }

  const flat = [];
  const mores = [];
  walkListing(json[1], flat, mores);
  console.log(`[snapshot] first page: ${flat.length} comments + ${mores.length} 'more' stubs`);

  for (let i = 0; i < Math.min(mores.length, MAX_MORE_BATCHES); i++) {
    if (i > 0) await sleep(PACE_MS);
    const stub = mores[i];
    const ids = Array.isArray(stub.children) ? stub.children.slice(0, 100) : [];
    if (ids.length === 0) continue;
    try {
      const moreUrl =
        `https://www.reddit.com/api/morechildren.json?api_type=json` +
        `&link_id=t3_${threadId}&children=${ids.join(",")}`;
      const moreJson = await fetchJson(moreUrl);
      const things = moreJson?.json?.data?.things || [];
      for (const t of things) if (t.kind === "t1") flat.push(t.data);
    } catch (e) {
      console.warn(`[snapshot] 'more' batch ${i} failed: ${e?.message ?? e}`);
    }
  }

  const seen = new Set();
  const comments = [];
  for (const c of flat) {
    if (!c.id || seen.has(c.id)) continue;
    seen.add(c.id);
    if (!c.body || c.body === "[deleted]" || c.body === "[removed]") continue;
    comments.push(flatten(c));
  }

  const result = {
    threadId,
    fetchedAt: new Date().toISOString(),
    commentCount: comments.length,
    comments,
  };

  if (outPath) {
    await writeFile(outPath, JSON.stringify(result, null, 2), "utf-8");
    console.log(`[snapshot] wrote ${comments.length} comments to ${outPath}`);
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}

main().catch((e) => {
  console.error("[snapshot] FATAL:", e?.stack ?? String(e));
  process.exit(1);
});
