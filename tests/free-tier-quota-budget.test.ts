import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";

const DAYS = 31;
const GB = 1_000_000_000;
const MiB = 1024 ** 2;
const limits = {
  edge: 1_000_000,
  functions: 1_000_000,
  bytes: 100 * GB,
  cpuSeconds: 14_400,
  reads: 500_000_000,
  writes: 10_000_000,
  dbBytes: 5 * GB,
  r2Bytes: 10 * GB,
  classA: 1_000_000,
  classB: 10_000_000,
  workersDaily: 100_000,
  workersMonthly: 100_000 * DAYS,
};

// Workload estimates and units are specified in quota-budget-v3.3.md.
const before = {
  pollSec: 55,
  backgroundSec: 900,
  focusSec: 0,
  swrSec: 0,
  updateSec: 0,
  cdnSec: 60,
  positionSec: 15,
  timeSec: 300,
  conditional: false,
  redirect: false,
};
const after = {
  pollSec: 300,
  backgroundSec: 0,
  focusSec: 600,
  swrSec: 180,
  updateSec: 6 * 3600,
  cdnSec: 600,
  positionSec: 60,
  timeSec: 300,
  conditional: true,
  redirect: true,
};

function misses(times: number[], ttl: number) {
  let next = 0;
  let count = 0;
  for (const time of times) {
    if (time < next) continue;
    next = time + ttl;
    count++;
  }
  return count;
}

function budget(users: 50 | 100, policy: typeof before, sessionsWithoutWs = 1) {
  const userDays = users * DAYS;
  const sessions = [900, 600, 600, 600];
  const opens = sessions.map((_, i) => i * 3 * 3600);
  const checks = misses(opens, policy.updateSec);
  const versionEdge = checks * userDays;
  // One warm CDN region, up to one origin fill per TTL in each launch hour.
  const fillsPerHour = policy.cdnSec === 0 ? users : Math.ceil(3600 / policy.cdnSec);
  const versionOrigin = checks * DAYS * Math.min(users, fillsPerHour);
  const polls = sessions
    .slice(0, sessionsWithoutWs)
    .reduce(
      (sum, seconds) => sum + Math.floor((seconds + policy.backgroundSec) / policy.pollSec),
      0,
    );
  // Foreground reconciliation is independent of UI cooldowns and periodic polling.
  const status = userDays * (opens.length + polls);
  const focus = misses([0, 60, 120], policy.focusSec);
  const tabs = misses([0, 120], policy.swrSec) + misses([60], policy.swrSec);
  const privateGets = userDays * opens.length * (focus + tabs);
  const unchanged = policy.conditional ? privateGets / 2 : 0;
  const flushes = (seconds: number) =>
    sessions.reduce((sum, duration) => sum + Math.ceil(duration / seconds), 0);
  const sync = userDays * (flushes(policy.positionSec) + flushes(policy.timeSec));
  const uploads = userDays / 10;
  const releases = 2;
  const installs = releases * users;
  const mirrored = policy.redirect ? installs / 2 : 0;
  const fills = policy.redirect ? releases : 0;
  const relayed = policy.redirect ? 0 : installs;

  const api = status + privateGets + sync + userDays + uploads * 3;
  const functions = api + versionOrigin + installs;
  const bytes =
    status * 4000 +
    (privateGets - unchanged) * 64_000 +
    unchanged * 1000 +
    sync * 2000 +
    userDays * 1_000_000 +
    uploads * 8000 +
    versionEdge * 4000 +
    installs * 1000 +
    relayed * 64 * MiB;
  const reads = status * 64 + privateGets * 512 + sync * 64 + userDays * 128 + uploads * 4096;
  const writes = api + sync * 5 + uploads * 512;
  const workersDaily = users * opens.length + 2;
  return {
    edge: api + versionEdge + installs,
    functions,
    bytes,
    cpuSeconds: (functions * 20 + uploads * 180 + relayed * 80) / 1000,
    reads,
    writes,
    dbBytes: GB + writes * 512,
    r2Bytes: 2 * GB + uploads * 2 * MiB * 2 + fills * 32 * MiB,
    classA: uploads * 2 + fills,
    classB: userDays * 4 + uploads * 2 + mirrored * 2,
    workersDaily,
    workersMonthly: workersDaily * DAYS,
  };
}

type Metric = keyof typeof limits;
const targets: Record<Metric, number> = {
  edge: 100,
  functions: 25,
  bytes: 20,
  cpuSeconds: 100,
  reads: 15,
  writes: 15,
  dbBytes: 100,
  r2Bytes: 50,
  classA: 15,
  classB: 15,
  workersDaily: 15,
  workersMonthly: 15,
};

function checkBudget(usage: Record<Metric, number>) {
  for (const metric of Object.keys(limits) as Metric[]) {
    const cap = (limits[metric] * targets[metric]) / 100;
    assert.ok(usage[metric] >= 0 && usage[metric] < cap, `${metric}: ${usage[metric]} >= ${cap}`);
  }
}

describe("31-day free-tier budget", () => {
  for (const users of [50, 100] as const) {
    it(`keeps ${users} daily readers within the strict targets`, () => {
      const old = budget(users, before);
      const current = budget(users, after);
      checkBudget(current);
      for (const metric of ["functions", "bytes", "reads", "writes"] as const) {
        assert.ok(current[metric] < old[metric], metric);
      }
    });
  }

  it("expires at the boundary and coalesces both 3 and 5 minute tab windows", () => {
    assert.equal(misses([0, 120, 180], 180), 2);
    assert.equal(misses([0, 120, 180], 300), 1);
    assert.equal(misses([0, 599, 600], 600), 2);
    assert.equal(misses([0, 0], 0), 2);
  });

  it("retains every opening check with WS and bounds a full month without WS", () => {
    const connected = budget(100, after, 0);
    const fallback = budget(100, after, 4);
    assert.equal(connected.functions, 221_602);
    assert.equal(fallback.functions - connected.functions, 9 * 100 * DAYS);
    checkBudget(fallback);
  });

  it("flags cold CDN or one-minute polling during prolonged WS outages", () => {
    const cold = budget(100, { ...after, cdnSec: 0 }, 4);
    assert.equal(cold.functions, cold.edge);
    assert.equal(cold.functions, 255_330);
    const frequent = budget(100, { ...after, pollSec: 60 }, 4);
    assert.equal(frequent.functions, 361_102);
    for (const over of [cold, frequent]) assert.throws(() => checkBudget(over), /functions/);
  });

  it("never discounts invocations or row reads for private 304s", () => {
    const full = budget(100, { ...after, conditional: false });
    const current = budget(100, after);
    assert.equal(full.functions, current.functions);
    assert.equal(full.reads, current.reads);
    assert.equal(full.bytes - current.bytes, 6 * 63_000 * 100 * DAYS);
    checkBudget(full);
  });

  it("charges the full desktop body only on relay", () => {
    const relay = budget(100, { ...after, redirect: false });
    const direct = budget(100, after);
    assert.equal(relay.bytes - direct.bytes, 200 * 64 * MiB);
    assert.equal(relay.functions, direct.functions);
  });

  it("checks the limits, four usage columns and both percentages in the audit", () => {
    const audit = source("docs/specs/client-v3/quota-budget-v3.3.md");
    const rows = audit
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .slice(2);
    const metrics = Object.keys(limits) as Metric[];
    assert.equal(rows.length, metrics.length);
    const small = budget(50, after);
    const large = budget(100, after);
    const columns = [budget(50, before), small, budget(100, before), large];
    metrics.forEach((key, index) => {
      const row = rows[index];
      assert.ok(row, key);
      const cells = row
        .split("|")
        .slice(2, -1)
        .map((cell) => cell.trim());
      const bytes = key === "bytes" || key === "dbBytes" || key === "r2Bytes";
      const limit = limits[key];
      const amounts = columns.map((usage) =>
        bytes ? (usage[key] / GB).toFixed(3) : usage[key].toLocaleString("en-US"),
      );
      const shares = [small, large].map((usage) => ((100 * usage[key]) / limit).toFixed(2) + "%");
      const cap = (limit / (bytes ? GB : 1)).toLocaleString("en-US");
      assert.deepEqual(cells, [cap, ...amounts, ...shares], key);
    });
  });
});

function source(path: string) {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

// Ignore layout around punctuation while keeping boundaries between identifiers.
function code(path: string) {
  return source(path)
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .replace(/ *([^\w\s]) */g, "$1");
}

// Accept literal products (e.g. 5 * 60 * 1000), never execute application source.
function milliseconds(code: string, name: string) {
  const product = code.match(new RegExp(`\\bconst ${name}=([0-9_*]+);`))?.[1];
  assert.ok(product, `missing numeric duration: ${name}`);
  return product.split("*").reduce((value, term) => value * Number(term.replaceAll("_", "")), 1);
}

describe("v3.3.0 quota controls in the source tree", () => {
  const mobile = "apps/web/src/server/mobile";
  const json = code(`${mobile}/anthology.ts`);
  const reading = code(`${mobile}/v3-auth-reading.ts`);

  it("keeps the public version cache and conditional response", () => {
    const route = code("apps/web/src/app/api/app/version/route.ts");
    assert.ok(route.includes(`s-maxage=${after.cdnSec},`));
    assert.ok(route.includes('matchesIfNoneMatch(request?.headers.get("if-none-match"),etag)'));
    assert.ok(route.includes("status:notModified?304:200,headers:{etag,"));
    const release = code("apps/web/src/lib/server/app-release.ts");
    assert.ok(milliseconds(release, "CACHE_TTL_MS") >= 300_000);
    assert.ok(milliseconds(release, "PUBLIC_REFRESH_COOLDOWN_MS") >= 60_000);
  });

  it("keeps private conditional reads out of shared caches, including 304", () => {
    const headers = json.split("function privateJsonHeaders(")[1]?.split("}")[0];
    const helper = json
      .split("export function mobilePrivateConditionalJson(")[1]
      ?.split("export function")[0];
    assert.ok(headers?.includes('"Cache-Control":"private,no-store"'));
    assert.ok(helper);
    assert.ok(helper.includes("const headers=privateJsonHeaders()"));
    assert.ok(helper.includes('headers.set("ETag",etag)'));
    assert.ok(helper.includes('matchesWeakEtag(request.headers.get("if-none-match"),etag)'));
    assert.ok(helper.includes("new Response(null,{status:304,headers})"));
    assert.ok(reading.includes("if(conditionalReads.has(id))return mobilePrivateConditionalJson("));
  });

  it("checks the actual anonymous cache argument and its s-maxage binding", () => {
    const circle = code(`${mobile}/v3-circle-powlshaw.ts`);
    const guard =
      'if(publicRoute&&request.method==="GET"&&!request.headers.has("authorization")&&' +
      '!request.headers.has("cookie"))return mobilePublicJson(output,';
    const age = circle.split(guard)[1]?.match(/^(\d+),/);
    assert.ok(Number(age?.[1]) >= 180);
    assert.ok(json.includes("s-maxage=${maxAgeSec},"));
    assert.ok(circle.includes("return mobilePrivateConditionalJson(output,request)"));
  });

  it("preserves default 307 delivery to both GitHub and R2", () => {
    const download = code("apps/web/src/app/api/app/download/[tag]/[platform]/route.ts");
    const direct = download.split("if(shouldRedirectGithubDirect){")[1]?.split("}")[0];
    assert.ok(direct?.includes("status:307,headers:{location:assetUrl,"));
    assert.ok(download.includes("status:307,headers:{location:signedGet,"));
  });

  it("keeps foreground fallback distinct from the live revocation check", () => {
    const rust = code("apps/client/src-tauri/src/remote/refresh.rs");
    const interval = rust.match(/\bconst POLL_INTERVAL:Duration=Duration::from_secs\((\d+)\);/);
    assert.ok(Number(interval?.[1]) >= after.pollSec);
    assert.ok(rust.includes("queue.set_poll_hint(POLL_INTERVAL.as_secs())"));
    assert.ok(rust.includes("self.refresh.due=None;if missing_grant{self.refresh.poll("));
    assert.ok(rust.includes("if active{return self.start(true);}self.due=None;"));
    assert.ok(reading.includes('"X-PowlShaw-Poll-Hint":result.data.subscription===null?"300":"0"'));
    assert.ok(reading.includes('status:"taken_down",canRead:false'));
  });
});
