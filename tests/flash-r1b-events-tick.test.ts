import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, maxDuration } from "../apps/web/src/app/api/internal/cron/events-tick/route";
import * as database from "../packages/db/src/client";
import { createP2Database, readSiteSetting } from "./helpers/p2-db";

const originalSecret = process.env["CRON_SECRET"];

afterEach(() => {
  if (originalSecret === undefined) delete process.env["CRON_SECRET"];
  else process.env["CRON_SECRET"] = originalSecret;
});

describe("events-tick workflow contract (M12)", () => {
  it("is a complete, dispatchable GitHub Actions schedule for the GET route", async () => {
    const workflow = await readFile(
      join(process.cwd(), ".github/workflows/events-tick.yml"),
      "utf8",
    );

    expect(workflow).toContain('cron: "*/30 * * * *"');
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("contents: read");
    expect(workflow).toContain("group: events-tick");
    expect(workflow).toContain("timeout-minutes: 5");
    expect(workflow).toContain("EVENTS_TICK_URL: ${{ secrets.EVENTS_TICK_URL }}");
    expect(workflow).toContain("CRON_SECRET: ${{ secrets.CRON_SECRET }}");
    expect(workflow).toContain("--request GET");
    expect(workflow).not.toContain("--request POST");
    expect(workflow).toContain('"${EVENTS_TICK_URL%/}/api/internal/cron/events-tick"');
    expect(workflow).toContain('--header "Authorization: Bearer ${CRON_SECRET}"');
    expect(workflow).toContain('if [ "$code" != "200" ]');
    expect(workflow).toContain(".ok == true");
    expect(workflow).toContain('.cacheTags | type == "array"');
    expect(workflow).not.toContain("--location");
    // Only record aggregate counters after validation.
    expect(workflow).toContain("printf '%s\\n' \"${response}\"");
  });
});

describe("events-tick route auth contract", () => {
  it("advances the revocation cursor by eight rows on a backlogged half-hour tick", async () => {
    const db = await createP2Database();
    const getDatabase = vi.spyOn(database, "getDatabase").mockResolvedValue(db);
    try {
      // Invalid events stay queued and advance the cursor without network I/O.
      for (let i = 1; i <= 9; i++) {
        await db.client.execute({
          sql: "INSERT INTO site_settings(key, value_json, updated_at) VALUES (?, '{}', '2001-01-01')",
          args: ["mobile.revocation." + i],
        });
      }
      process.env["CRON_SECRET"] = "test-tick";
      const response = await GET(
        new Request("https://powlshaw.test/api/internal/cron/events-tick", {
          headers: { authorization: "Bearer test-tick" },
        }),
      );
      expect(response.status).toBe(200);
      expect(await readSiteSetting(db.client, "cleanup.revocation_cursor")).toBe(
        "mobile.revocation.8",
      );
    } finally {
      getDatabase.mockRestore();
      db.client.close();
    }
  });

  it("pins the long-running tick duration", () => {
    expect(maxDuration).toBe(300);
  });

  it("returns 503 without a configured secret instead of calling the database", async () => {
    delete process.env["CRON_SECRET"];
    const response = await GET(new Request("https://powlshaw.test/api/internal/cron/events-tick"));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "cron_not_configured",
    });
  });

  it("rejects a wrong bearer before touching the database", async () => {
    process.env["CRON_SECRET"] = "expected-secret";
    const response = await GET(
      new Request("https://powlshaw.test/api/internal/cron/events-tick", {
        headers: { authorization: "Bearer wrong-secret" },
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ ok: false, error: "unauthorized" });
  });
});
