import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { classifyRunnerLoss, isRunnerLossMessage, errorLines, collectJobs, apiGetter, API_ATTEMPTS } = require("../.github/scripts/classify-runner-loss.cjs");

// Real annotation texts from parity-default runner losses (bulletin #1622).
const LOST_COMM =
  "The self-hosted runner lost communication with the server. Verify the machine is running and has a healthy network connection. Anything in your workflow that terminates the runner process, starves it for CPU/Memory, or blocks its network access can cause this error.";
const SHUTDOWN = "The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.";
const CANCELED = "The operation was canceled.";
const EXIT1 = "Process completed with exit code 1.";

const job = (name, conclusion, annotations = [], hasLog = true) => ({ name, conclusion, annotations, hasLog });

describe("isRunnerLossMessage", () => {
  test("matches the three runner-loss wordings", () => {
    for (const m of [LOST_COMM, SHUTDOWN, CANCELED]) assert.equal(isRunnerLossMessage(m), true, m);
  });
  test("does not match ordinary failures or timeouts", () => {
    assert.equal(isRunnerLossMessage(EXIT1), false);
    assert.equal(isRunnerLossMessage("The job running on runner parity-default has exceeded the maximum execution time of 35 minutes."), false);
  });
});

describe("classifyRunnerLoss", () => {
  test("all-runner-loss: every red job is a lost runner (annotation or no log)", () => {
    const r = classifyRunnerLoss([
      job("Nightly S1 (preview)", "failure", [LOST_COMM]),
      job("Nightly S8 (preview)", "cancelled", [SHUTDOWN]),
      job("Nightly S5 (preview)", "failure", [CANCELED]),
      job("Nightly S6 (preview)", "failure", [], false),
      job("Nightly S3", "success"),
      job("Nightly S9", "skipped"),
    ]);
    assert.equal(r.verdict, "all-runner-loss", ">> FAIL: classifier: all runner-loss legs must yield all-runner-loss");
    assert.equal(r.runnerLoss.length, 4);
    assert.deepEqual(r.other, []);
  });

  test("mixed: one real failure among runner losses", () => {
    const r = classifyRunnerLoss([
      job("Nightly S1", "failure", [LOST_COMM]),
      job("Nightly S2", "failure", [EXIT1]),
    ]);
    assert.equal(r.verdict, "mixed");
    assert.deepEqual(r.runnerLoss, ["Nightly S1"]);
    assert.deepEqual(r.other, ["Nightly S2"]);
  });

  test("none: red jobs but no runner loss, or no red jobs at all", () => {
    assert.equal(classifyRunnerLoss([job("a", "failure", [EXIT1])]).verdict, "none");
    assert.equal(classifyRunnerLoss([job("a", "success"), job("b", "skipped")]).verdict, "none");
    assert.equal(classifyRunnerLoss([]).verdict, "none");
  });

  test("a job with a log and no annotation is a real failure, not runner loss", () => {
    assert.equal(classifyRunnerLoss([job("a", "failure", [], true)]).verdict, "none");
  });

  test("a no-log job carrying an unrecognised failure annotation is not runner loss", () => {
    assert.equal(classifyRunnerLoss([job("a", "failure", [EXIT1], false)]).verdict, "none");
  });

  test("a runner-loss annotation alongside a real failure annotation is not runner loss", () => {
    assert.equal(classifyRunnerLoss([job("a", "failure", [EXIT1, SHUTDOWN])]).verdict, "none");
  });

  test("the report job itself is ignored (in progress in nightly-report, finished in the rerun workflow)", () => {
    const r = classifyRunnerLoss([
      job("Nightly S1", "failure", [LOST_COMM]),
      job("Nightly E2E Report", "failure", [EXIT1]),
    ]);
    assert.equal(r.verdict, "all-runner-loss");
  });
});

describe("collectJobs (stubbed GitHub API)", () => {
  const ts = "2026-09-28T09:39:10.5386636Z";
  // S9 of run 36403307544: no check-run annotation, shutdown signal only in the log.
  const S9_LOG = `${ts} Download action repository 'actions/checkout@v6'\n${ts} ##[error]${SHUTDOWN}\n${ts} Cleaning up orphan processes\n`;

  function stubFetch(routes) {
    return async (url) => {
      for (const [frag, make] of routes) if (url.includes(frag)) return make();
      throw new Error(`unrouted ${url}`);
    };
  }
  const json = (body) => () => ({ ok: true, status: 200, json: async () => body });
  const text = (body) => () => ({ ok: true, status: 200, text: async () => body });
  const notFound = () => ({ ok: false, status: 404, body: null });

  test("errorLines pulls ##[error] messages out of a timestamped log", () => {
    assert.deepEqual(errorLines(S9_LOG), [SHUTDOWN]);
  });

  test("annotation-less job whose log only shows a shutdown signal is runner loss", async () => {
    const fetchImpl = stubFetch([
      ["/jobs?", json({ jobs: [{ id: 1, name: "Nightly S9", conclusion: "failure" }, { id: 2, name: "Nightly S1", conclusion: "success" }] })],
      ["/check-runs/1/annotations", json([])],
      ["/actions/jobs/1/logs", text(S9_LOG)],
    ]);
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, token: "t", fetchImpl });
    assert.equal(classifyRunnerLoss(jobs).verdict, "all-runner-loss");
  });

  test("failure annotation wins; log is not fetched (real check-run 110599161716 wording)", async () => {
    const fetchImpl = stubFetch([
      ["/jobs?", json({ jobs: [{ id: 3, name: "Nightly s-transfer", conclusion: "failure" }] })],
      ["/check-runs/3/annotations", json([{ annotation_level: "failure", message: LOST_COMM }, { annotation_level: "notice", message: "x" }])],
    ]);
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, token: "t", fetchImpl });
    assert.deepEqual(jobs[0].annotations, [LOST_COMM]);
    assert.equal(classifyRunnerLoss(jobs).verdict, "all-runner-loss");
  });

  test("no annotation and a 404 log (BlobNotFound) is runner loss; a normal failing log is not", async () => {
    const fetchImpl = stubFetch([
      ["/jobs?", json({ jobs: [{ id: 4, name: "A", conclusion: "failure" }, { id: 5, name: "B", conclusion: "failure" }] })],
      ["/annotations", json([])],
      ["/actions/jobs/4/logs", notFound],
      ["/actions/jobs/5/logs", text(`${ts} ##[error]${EXIT1}\n`)],
    ]);
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, token: "t", fetchImpl });
    const r = classifyRunnerLoss(jobs);
    assert.equal(r.verdict, "mixed");
    assert.deepEqual(r.runnerLoss, ["A"]);
  });
});

describe("collectJobs: counted job set and unknown state (#1652, #1651)", () => {
  const json = (body) => () => ({ ok: true, status: 200, json: async () => body });
  const stubFetch = (routes) => async (url) => {
    for (const [frag, make] of routes) if (url.includes(frag)) return make();
    throw new Error(`unrouted ${url}`);
  };
  const LOST = [{ annotation_level: "failure", message: "The self-hosted runner lost communication with the server." }];

  test("excludeRe drops jobs outside nightly-report's needs before anything is read", async () => {
    const seen = [];
    const base = stubFetch([
      ["/attempts/1/jobs?", json({ jobs: [{ id: 1, name: "Nightly S1 pool (preview)", conclusion: "failure" }, { id: 2, name: "Chain-call arg encoding (all extrinsics)", conclusion: null, status: "queued" }] })],
      ["/check-runs/1/annotations", json(LOST)],
    ]);
    const fetchImpl = (url, o) => { seen.push(url); return base(url, o); };
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, attempt: 1, token: "t", excludeRe: /^Chain-call arg encoding/, fetchImpl });
    assert.equal(classifyRunnerLoss(jobs).verdict, "all-runner-loss", ">> FAIL: classifier: the excluded queued job must not block or change the verdict");
    assert.ok(!seen.some((u) => u.includes("/check-runs/2/")), ">> FAIL: classifier: an excluded job must not be read");
  });

  test("a counted job with no conclusion yet throws (the CLI turns it into verdict=error)", async () => {
    const fetchImpl = stubFetch([
      ["/attempts/1/jobs?", json({ jobs: [{ id: 1, name: "Nightly S1", conclusion: "failure" }, { id: 2, name: "Nightly S8", conclusion: null, status: "in_progress" }] })],
      ["/check-runs/1/annotations", json(LOST)],
    ]);
    await assert.rejects(
      collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, attempt: 1, token: "t", fetchImpl }),
      /unknown state: 1 counted job\(s\) not finished \(Nightly S8\)/,
      ">> FAIL: classifier: an unfinished counted job must fail closed",
    );
  });

  test("the report job is never counted even while it is in progress", async () => {
    const fetchImpl = stubFetch([
      ["/attempts/1/jobs?", json({ jobs: [{ id: 1, name: "Nightly S1", conclusion: "failure" }, { id: 2, name: "Nightly E2E Report", conclusion: null, status: "in_progress" }] })],
      ["/check-runs/1/annotations", json(LOST)],
    ]);
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, attempt: 1, token: "t", fetchImpl });
    assert.equal(classifyRunnerLoss(jobs).verdict, "all-runner-loss");
  });
});

// bulletin #1724/#1726: two "night not accounted" issues in two days, both on a plain
// 502 from the jobs endpoint. Fail-closed is right; not retrying first is not.
describe("apiGetter retries a transient GitHub failure", () => {
  const noSleep = async () => {};

  test("a 502 that then succeeds returns the body instead of throwing", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return calls === 1
        ? { ok: false, status: 502, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => ({ jobs: [] }) };
    };
    const get = apiGetter({ token: "t", fetchImpl, sleep: noSleep });
    assert.deepEqual(await get("https://x/jobs"), { jobs: [] },
      ">> FAIL: bulletin #1724: a single 502 from GitHub still fails the read, so the watchdog files a night it could have read on a retry");
    assert.equal(calls, 2, ">> FAIL: bulletin #1724: expected exactly one retry after the 502");
  });

  test("a 404 is the answer, not a transient failure, so it is not retried", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const get = apiGetter({ token: "t", fetchImpl, sleep: noSleep });
    await assert.rejects(() => get("https://x/jobs"), /-> 404/);
    assert.equal(calls, 1,
      ">> FAIL: bulletin #1724: a 404 was retried, which delays a real error behind pointless backoff");
  });

  test("a 502 on every attempt still throws, so an unreadable night is filed", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return { ok: false, status: 502, json: async () => ({}) };
    };
    const get = apiGetter({ token: "t", fetchImpl, sleep: noSleep });
    await assert.rejects(() => get("https://x/jobs"), /-> 502/,
      ">> FAIL: bulletin #1651: retrying must not turn a genuinely unreadable night into a silent pass");
    assert.equal(calls, API_ATTEMPTS, `>> FAIL: bulletin #1724: expected ${API_ATTEMPTS} attempts, got ${calls}`);
  });

  test("a socket error is retried like a 502", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNRESET");
      return { ok: true, status: 200, json: async () => ({ jobs: [] }) };
    };
    const get = apiGetter({ token: "t", fetchImpl, sleep: noSleep });
    assert.deepEqual(await get("https://x/jobs"), { jobs: [] },
      ">> FAIL: bulletin #1724: a dropped socket is the same transient class as a 502 and must not fail the read outright");
  });
});

// bulletin #1809/#1810: the per-red-job LOG fetch in collectJobs used to be a bare
// fetchImpl call — one 502 read as "no log", which is exactly the runner-loss
// signature, so a transient API error could flip a real failure into
// all-runner-loss and defer the night's issue to a watchdog that then also
// failed on its own 502. The log fetch now goes through fetchWithRetry, and
// only a definitive 404 means "no log"; a 5xx that survives every retry throws
// (fail closed, bulletin #1651).
describe("collectJobs retries the job-log fetch before reading it as runner loss (bulletin #1809, bulletin #1810)", () => {
  const noSleep = async () => {};
  const ts = "2026-11-20T04:00:00Z";
  const json = (body) => () => ({ ok: true, status: 200, json: async () => body });
  const text = (body) => () => ({ ok: true, status: 200, text: async () => body });
  const jobsRoute = ["/jobs?", json({ jobs: [{ id: 9, name: "Nightly S9", conclusion: "failure" }] })];
  const annotationsRoute = ["/check-runs/9/annotations", json([])];

  test("a 502 on the log fetch is retried; the log's ##[error] line is then read", async () => {
    let logCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes("/jobs?")) return jobsRoute[1]();
      if (url.includes("/annotations")) return annotationsRoute[1]();
      if (url.includes("/logs")) {
        logCalls += 1;
        return logCalls === 1
          ? { ok: false, status: 502, body: null }
          : text(`${ts} ##[error]${SHUTDOWN}\n`)();
      }
      throw new Error(`unrouted ${url}`);
    };
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, token: "t", fetchImpl, sleep: noSleep });
    assert.equal(logCalls, 2, ">> FAIL: bulletin #1809: expected the 502 log fetch to be retried once");
    assert.equal(classifyRunnerLoss(jobs).verdict, "all-runner-loss");
  });

  test("a 502 on every log attempt throws (fail closed) instead of reading as no-log runner loss", async () => {
    let logCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes("/jobs?")) return jobsRoute[1]();
      if (url.includes("/annotations")) return annotationsRoute[1]();
      if (url.includes("/logs")) {
        logCalls += 1;
        return { ok: false, status: 502, body: null };
      }
      throw new Error(`unrouted ${url}`);
    };
    await assert.rejects(
      collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, token: "t", fetchImpl, sleep: noSleep }),
      /\/logs -> 502/,
      ">> FAIL: bulletin #1809/#1651: a persistently 5xx log endpoint must fail closed, not classify as runner loss",
    );
    assert.equal(logCalls, API_ATTEMPTS, ">> FAIL: bulletin #1809: expected the bounded retry count on the log fetch");
  });

  test("a socket error on the log fetch is retried like a 502", async () => {
    let logCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes("/jobs?")) return jobsRoute[1]();
      if (url.includes("/annotations")) return annotationsRoute[1]();
      if (url.includes("/logs")) {
        logCalls += 1;
        if (logCalls === 1) throw new Error("ECONNRESET");
        return text(`${ts} ##[error]${EXIT1}\n`)();
      }
      throw new Error(`unrouted ${url}`);
    };
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, token: "t", fetchImpl, sleep: noSleep });
    assert.equal(logCalls, 2);
    assert.equal(classifyRunnerLoss(jobs).verdict, "none", ">> FAIL: bulletin #1809: after the retry the real failure log must classify as a real failure");
  });

  test("a 404 log is still 'no log' (runner loss) and is not retried", async () => {
    let logCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes("/jobs?")) return jobsRoute[1]();
      if (url.includes("/annotations")) return annotationsRoute[1]();
      if (url.includes("/logs")) {
        logCalls += 1;
        return { ok: false, status: 404, body: null };
      }
      throw new Error(`unrouted ${url}`);
    };
    const jobs = await collectJobs({ apiUrl: "https://x", repo: "o/r", runId: 9, token: "t", fetchImpl, sleep: noSleep });
    assert.equal(logCalls, 1, ">> FAIL: bulletin #1809: a 404 is the answer (BlobNotFound), not a transient failure — do not retry it");
    assert.equal(classifyRunnerLoss(jobs).verdict, "all-runner-loss");
  });
});

// bulletin #1809/#1810: the bulletin #1724 retry spanned about 1.75 s and a longer 502 still filed
// a false "night not accounted" issue. The window is now 1, 2, 4, 8, 16 s.
describe("GitHub API retry window (bulletin #1809, bulletin #1810)", () => {
  const res502 = (retryAfter = null) => ({ ok: false, status: 502, headers: { get: (h) => (h.toLowerCase() === "retry-after" ? retryAfter : null) }, json: async () => ({}) });
  const res200 = () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ jobs: [] }) });

  test("four consecutive 502s then a 200 succeeds, sleeping 1, 2, 4, 8 s", async () => {
    const slept = [];
    let calls = 0;
    const fetchImpl = async () => (++calls <= 4 ? res502() : res200());
    const get = apiGetter({ token: "t", fetchImpl, sleep: async (ms) => { slept.push(ms); } });
    assert.deepEqual(await get("https://x/jobs"), { jobs: [] });
    assert.deepEqual(slept, [1000, 2000, 4000, 8000], ">> FAIL: bulletin #1809: backoff must be 1, 2, 4, 8 s");
  });

  test("persistent 502 makes API_ATTEMPTS calls and sleeps 1, 2, 4, 8, 16 s", async () => {
    const slept = [];
    const get = apiGetter({ token: "t", fetchImpl: async () => res502(), sleep: async (ms) => { slept.push(ms); } });
    await assert.rejects(() => get("https://x/jobs"), /-> 502/);
    assert.deepEqual(slept, [1000, 2000, 4000, 8000, 16000]);
    assert.equal(slept.length, API_ATTEMPTS - 1);
  });

  test("Retry-After: 3 sleeps 3000 ms", async () => {
    const slept = [];
    let calls = 0;
    const fetchImpl = async () => (++calls === 1 ? res502("3") : res200());
    await apiGetter({ token: "t", fetchImpl, sleep: async (ms) => { slept.push(ms); } })("https://x/j");
    assert.deepEqual(slept, [3000]);
  });

  test("Retry-After: 120 is capped at 30000 ms", async () => {
    const slept = [];
    let calls = 0;
    const fetchImpl = async () => (++calls === 1 ? res502("120") : res200());
    await apiGetter({ token: "t", fetchImpl, sleep: async (ms) => { slept.push(ms); } })("https://x/j");
    assert.deepEqual(slept, [30000]);
  });

  test("a socket error uses the plain backoff, and a retried response body is cancelled", async () => {
    const slept = [];
    let calls = 0;
    let cancelled = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNRESET");
      if (calls === 2) return { ...res502("5"), body: { cancel: async () => { cancelled += 1; } } };
      return res200();
    };
    await apiGetter({ token: "t", fetchImpl, sleep: async (ms) => { slept.push(ms); } })("https://x/j");
    assert.deepEqual(slept, [1000, 5000]);
    assert.equal(cancelled, 1);
  });
});
