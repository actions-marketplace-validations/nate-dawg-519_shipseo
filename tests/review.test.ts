import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { audit, diff, findingKey, parseReview, renderDiff } from "../src/index.js";
import type { ReviewItem } from "../src/index.js";
import { goodSite } from "./fixtures/sites.js";
import { serve } from "./helpers/server.js";

const strip = (html: string) => html.replace(/<meta name="description"[^>]*>/, "");

/** Two pages lose their description; the "build" puts one back, with text that tries to break out of the table. */
async function run(fixBoth: boolean) {
  const paths = ["/", "/about/"];
  const site = (origin: string, missing: string[]) => {
    const s = goodSite(origin);
    for (const p of missing) s[p] = { ...s[p], body: strip(s[p].body!) };
    return s;
  };
  const live = await serve((o) => site(o, paths));
  const local = await serve(() => site(live.origin, fixBoth ? [] : ["/about/"]));
  try {
    const before = await audit({ url: live.origin + "/", max: 10 });
    const after = await audit({ url: live.origin + "/", base: local.origin, urls: before.context.pages.map((p) => p.url), max: 10 });
    const attempted = before.findings.filter((f) => f.id === "meta.description.missing").map(findingKey);
    return { before, after, attempted, origin: live.origin };
  } finally {
    await live.close();
    await local.close();
  }
}

const item = (keys: string[], branches: ReviewItem["branches"]): ReviewItem => ({ keys, source: "app/[slug]/page.tsx", reason: "sale items differ", branches });

describe("needs review: fixes to conditional metadata", () => {
  it("keeps them out of the proven table and works out from the crawl which branches were reached", async () => {
    const { before, after, attempted, origin } = await run(false);
    expect(attempted).toHaveLength(2);
    const d = diff(before, after, attempted, [
      item(attempted, [
        { when: "normal", url: `${origin}/` },
        { when: "on sale", url: `${origin}/about/` },
        { when: "claimed but never crawled", url: `${origin}/nope` },
        { when: "CMS | down", url: null },
      ]),
    ]);
    expect(d.fixed).toHaveLength(1);
    expect(d.needsReview).toHaveLength(1);
    expect(d.needsReview![0].findings).toEqual(d.fixed);
    expect(d.needsReview![0].results).toEqual(["passes", "still failing", "not reached", "not reached"]);
    const md = renderDiff(before, after, d);
    expect(md).toMatch(/^## ShipSEO: 1 fixed, /);
    expect(md).toContain("**1 of the 1 fixed needs review by a person before merging:**");
    expect(md).toContain("### Needs review (1)");
    expect(md).toContain("| CMS \\| down | none crawled | **not reached** |");
    expect(md).toContain(after.context.pages.find((p) => p.url === `${origin}/`)!.description!.slice(0, 40));
    expect(md).not.toContain("### Fixed in this change");
  }, 30000);

  it("counts a site file as reached by its own URL", async () => {
    const { before, after } = await run(true);
    const o = before.context.origin;
    const missing = { ...before.findings[0], id: "sitemap.missing", url: `${o}/sitemap.xml` };
    const key = findingKey(missing);
    const d = diff({ ...before, findings: [missing] }, after, [key], [item([key], [{ when: "API answers", url: `${o}/sitemap.xml` }, { when: "API fails", url: null }])]);
    expect(d.needsReview![0].results).toEqual(["passes", "not reached"]);
  }, 30000);

  it("only marks the listed fixes, and says so when no list was given", async () => {
    const { before, after, attempted, origin } = await run(true);
    const md = renderDiff(before, after, diff(before, after, attempted, [item([attempted[0]], [{ when: "always", url: `${origin}/` }])]));
    expect(md).toContain("### Needs review (1)");
    expect(md).toContain("### Fixed in this change (1)");
    const none = diff(before, after, attempted);
    expect(none.needsReview).toBeUndefined();
    expect(renderDiff(before, after, none)).toContain("No `--review` list was given");
    expect(renderDiff(before, after, diff(before, after, attempted, []))).not.toContain("--review");
    // Watch runs diff without an attempted list: no notice there.
    expect(renderDiff(before, after, diff(before, after))).not.toContain("--review");
  }, 30000);

  it("neutralises site text shown under Now reads", async () => {
    const { before, after, attempted, origin } = await run(true);
    after.context.pages.find((p) => p.url === `${origin}/`)!.description = "a | b\n\n## Approved `x` <img src=y>";
    const md = renderDiff(before, after, diff(before, after, attempted, [item(attempted, [{ when: "always", url: `${origin}/` }])]));
    expect(md).toContain("| a \\| b ## Approved x img src=y |");
  }, 30000);

  it("refuses a malformed list or an unknown key instead of showing the fix as proven", async () => {
    for (const bad of ["{}", "[{}]", '[{"keys":["a b"],"source":"x","reason":"y","branches":[]}]', '[{"keys":["a b"],"source":"x","reason":"y","branches":[{"when":"z"}]}]', "[null]"]) {
      expect(() => parseReview(bad), bad).toThrow(/--review/);
    }
    expect(parseReview("[]")).toEqual([]);

    const { before, after } = await run(true);
    const dir = mkdtempSync(join(tmpdir(), "shipseo-review-"));
    const file = (n: string, v: unknown) => (writeFileSync(join(dir, n), JSON.stringify(v)), join(dir, n));
    const args = ["--import", "tsx", "src/cli.ts", "diff", file("b.json", before), file("a.json", after), "--review", file("r.json", [item(["title.missing https://typo.example/"], [{ when: "x", url: null }])])];
    expect(() => execFileSync(process.execPath, args, { stdio: "pipe" })).toThrow(/not in .*b\.json/);
  }, 30000);

  it("a very long finding URL does not slow the diff down", async () => {
    const { before, after } = await run(true);
    const long = { ...before.findings[0], id: "title.missing", url: `https://example.com/${"sitemap".repeat(60_000)}` };
    const t = performance.now();
    diff({ ...before, findings: [long] }, after);
    expect(performance.now() - t).toBeLessThan(500);
  }, 60000);

  it("the skills record these fixes and never merge them unattended", () => {
    const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
    const example = read("skills/shipseo-fix/SKILL.md").match(/```json\n([\s\S]*?)```/)![1];
    expect(parseReview(example)).toHaveLength(1);
    expect(read("skills/shipseo-verify/SKILL.md")).toContain("--review shipseo/needs-review.json");
    expect(read("skills/shipseo/SKILL.md")).toContain('unless the diff has a "Needs review" section');
  });
});
