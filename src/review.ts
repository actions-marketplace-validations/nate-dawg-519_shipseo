import { elementFor } from "./build.js";
import type { CrawlResult, Finding, PageData } from "./types.js";

/** One path the source can take to produce the value, and a page that takes it. `url` is null when no crawled page does. */
export interface ReviewBranch {
  when: string;
  url: string | null;
}

/** A fix whose value depends on a condition or on data known only at run time, recorded by whoever made it. */
export interface ReviewItem {
  /** Finding keys the fix covers, as in attempted.json. */
  keys: string[];
  source: string;
  reason: string;
  branches: ReviewBranch[];
}

const HEAD_ELEMENTS = new Set(["title", "description", "canonical", "robots", "og", "jsonld", "hreflang"]);

const trim = (u: string) => u.replace(/\/$/, "");
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Reads needs-review.json. A malformed entry is an error, never skipped: skipping it would show the fix as proven. */
export function parseReview(json: string): ReviewItem[] {
  const raw = JSON.parse(json) as unknown;
  if (!Array.isArray(raw)) throw new Error("--review must be a JSON array (use [] when no fix needs review)");
  return raw.map((entry, i) => {
    const r = (entry ?? {}) as Partial<ReviewItem>;
    const fail = (what: string) => new Error(`--review entry ${i + 1}: ${what}`);
    if (!Array.isArray(r.keys) || !r.keys.length || !r.keys.every(text)) throw fail('"keys" must list at least one "<id> <url>" key');
    if (!text(r.source)) throw fail('"source" must name the file the fix is in');
    if (!text(r.reason)) throw fail('"reason" must say what the value depends on');
    if (!Array.isArray(r.branches) || !r.branches.length) throw fail('"branches" must list at least one branch');
    const branches = r.branches.map((b) => {
      if (!text(b?.when) || !(b.url === null || text(b.url))) throw fail('each branch needs "when" and "url" (null when no crawled page takes it)');
      return { when: b.when, url: b.url };
    });
    return { keys: r.keys, source: r.source, reason: r.reason, branches };
  });
}

/** True when the finding is about a tag in the head, the kind that is often set by a condition or a route parameter. */
export function isHeadFinding(f: Finding): boolean {
  const el = elementFor(f.id);
  return el !== undefined && HEAD_ELEMENTS.has(el);
}

/** The page, only if this crawl fetched it and got a 200. The claim that a branch was reached is checked here, not taken on trust. */
export function reachedPage(r: CrawlResult, url: string): PageData | undefined {
  return r.context.pages.find((p) => p.status === 200 && (trim(p.url) === trim(url) || trim(p.requestedUrl) === trim(url)));
}
