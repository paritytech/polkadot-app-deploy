import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  findLastSyncDate,
  hasPortableTitle,
  touchesPortablePaths,
  isIntentionallyDivergent,
  isOutstandingPr,
  daysBehind,
  formatOutstandingBody,
} from "../.github/scripts/twin-lag.mjs";

const SINCE = "2026-11-20T10:00:00+00:00";
const NOW = "2026-12-01T12:00:00+00:00";

describe("findLastSyncDate", () => {
  test("picks the newest sync(...) commit's date", () => {
    const log = [
      "2026-11-30T09:00:00+00:00\tchore(release): bump version to 0.24.0 (#326)",
      "2026-11-28T08:00:00+00:00\tsync: migrate to polkadot-api v3 (bulletin #1741) (#323)",
      "2026-11-20T08:00:00+00:00\tsync: upstream catch-up 2026-10-24 (bulletin #1711) (#320)",
    ].join("\n");
    assert.equal(findLastSyncDate(log), "2026-11-28T08:00:00+00:00");
  });
  test("returns null when no sync commit exists", () => {
    assert.equal(findLastSyncDate("2026-11-30T09:00:00+00:00\tchore: bump (#1)"), null);
  });
});

describe("hasPortableTitle", () => {
  test("accepts the four prefixes, case-insensitively", () => {
    for (const t of ["fix(a): x", "ci(b): y", "test(z): w", "feat(v): u", "FIX(a): upper"]) {
      assert.equal(hasPortableTitle(t), true, t);
    }
  });
  test("rejects other prefixes and bare words", () => {
    for (const t of ["chore: x", "docs: y", "fix without paren", "refactor: z", ""]) {
      assert.equal(hasPortableTitle(t), false, t);
    }
  });
});

describe("touchesPortablePaths", () => {
  test("matches src/, test/, .github/ only", () => {
    assert.equal(touchesPortablePaths([{ path: "src/deploy.ts" }]), true);
    assert.equal(touchesPortablePaths(["test/e2e.test.js"]), true);
    assert.equal(touchesPortablePaths([{ path: ".github/workflows/e2e.yml" }]), true);
    assert.equal(touchesPortablePaths([{ path: "docs/README.md" }, { path: "package.json" }]), false);
  });
});

describe("isOutstandingPr", () => {
  const base = { title: "fix(x): y", mergedAt: "2026-11-25T10:00:00+00:00", body: "", files: [{ path: "src/x.ts" }] };
  test("accepts a merged portable PR after the last sync", () => {
    assert.equal(isOutstandingPr(base, SINCE), true);
  });
  test("rejects PRs merged before the last sync", () => {
    assert.equal(isOutstandingPr({ ...base, mergedAt: "2026-11-01T00:00:00+00:00" }, SINCE), false);
  });
  test("rejects non-portable titles and paths", () => {
    assert.equal(isOutstandingPr({ ...base, title: "chore: x" }, SINCE), false);
    assert.equal(isOutstandingPr({ ...base, files: [{ path: "docs/x.md" }] }, SINCE), false);
  });
  test("excludes twin: not applicable in any case", () => {
    assert.equal(isOutstandingPr({ ...base, body: "Twin: NOT APPLICABLE — self-authorization grant" }, SINCE), false);
    assert.equal(isIntentionallyDivergent("twin: not applicable"), true);
  });
});

describe("daysBehind", () => {
  test("whole days since merge, floored at zero", () => {
    assert.equal(daysBehind("2026-11-25T10:00:00+00:00", NOW), 6);
    assert.equal(daysBehind("2026-12-01T11:00:00+00:00", NOW), 0);
  });
});

describe("formatOutstandingBody", () => {
  const row = { number: 1742, url: "https://github.com/paritytech/bulletin-deploy/pull/1742", title: "fix(a): b", mergedAt: "2026-11-25T10:00:00+00:00", days: 6 };
  test("lists rows with PR number, title, merged date, days behind", () => {
    const body = formatOutstandingBody([row], NOW);
    assert.match(body, /#1742\]\(https:\/\/github\.com\/paritytech\/bulletin-deploy\/pull\/1742\)/);
    assert.match(body, /merged 2026-11-25, 6 days behind/);
    assert.match(body, /1 item/);
  });
  test("empty list says the twin is in sync", () => {
    assert.match(formatOutstandingBody([], NOW), /None — twin is in sync/);
  });
});
