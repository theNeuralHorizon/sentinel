// Needs a real Postgres with 0000_init.sql applied, like apps/analyzer's test.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createDb, eq, schema } from "@sentinel/db";
import { remediationsRoute } from "../src/routes/remediations";
import { N8nClient } from "../src/services/n8n";

const url = process.env.SENTINEL_TEST_DATABASE_URL;

describe.skipIf(!url)("approving a remediation", () => {
  const db = createDb(url ?? "postgres://unused@localhost/unused");
  let id = "";
  let projectId = "";
  let calls = 0;
  let n8nReply: () => Response | Promise<Response>;
  let n8n: ReturnType<typeof Bun.serve>;

  beforeEach(async () => {
    calls = 0;
    n8nReply = () => Response.json({ executionId: "run-1" });
    n8n = Bun.serve({
      port: 0,
      fetch: () => {
        calls += 1;
        return n8nReply();
      },
    });
    const [project] = await db
      .insert(schema.projects)
      .values({ slug: `test-${crypto.randomUUID()}`, name: "test" })
      .returning();
    const [scan] = await db.insert(schema.scans).values({ projectId: project!.id }).returning();
    const [component] = await db
      .insert(schema.components)
      .values({
        scanId: scan!.id,
        projectId: project!.id,
        ecosystem: "npm",
        name: "lodash",
        version: "4.17.11",
        purl: "pkg:npm/lodash@4.17.11",
      })
      .returning();
    const [vulnerability] = await db
      .insert(schema.vulnerabilities)
      .values({ componentId: component!.id, scanId: scan!.id, advisoryId: "GHSA-test", summary: "test", severity: "high" })
      .returning();
    const [remediation] = await db
      .insert(schema.remediations)
      .values({ vulnerabilityId: vulnerability!.id, kind: "pr_bump", workflowId: "sentinel-pr_bump" })
      .returning();
    id = remediation!.id;
    projectId = project!.id;
  });

  afterEach(async () => {
    await n8n.stop(true);
    // The analyzer's test shares this database and works on any vulnerability in it.
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId));
  });
  afterAll(async () => {
    await db.$client.end();
  });

  function approve(baseUrl = n8n.url.href, timeoutMs?: number): Promise<Response> {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("db" as never, db as never);
      c.set("n8n" as never, new N8nClient({ baseUrl }, timeoutMs) as never);
      c.set("natsUrl" as never, "" as never);
      return next();
    });
    app.route("/", remediationsRoute);
    return Promise.resolve(
      app.request(`/${id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvedBy: "test" }),
      }),
    );
  }

  const stored = async () => {
    const [row] = await db.select().from(schema.remediations).where(eq(schema.remediations.id, id));
    return row!;
  };

  test("says which workflow is missing, and can be sent again once it exists", async () => {
    n8nReply = () => Response.json({ code: 404, message: "not registered" }, { status: 404 });
    const failed = await approve();
    expect(failed.status).toBe(502);
    expect((await stored()).state).toBe("failed");
    expect((await stored()).errorMessage).toContain('no active workflow "sentinel-pr_bump"');

    n8nReply = () => Response.json({ executionId: "run-2" });
    expect((await approve()).status).toBe(200);
    expect(await stored()).toMatchObject({ state: "dispatched", executionId: "run-2", errorMessage: null });
  });

  test.each([
    ["n8n is not set up", "", "not configured"],
    ["n8n is not running", "http://localhost:1", "Could not reach n8n"],
  ])("explains that %s", async (_name, baseUrl, message) => {
    expect((await approve(baseUrl)).status).toBe(502);
    expect((await stored()).errorMessage).toContain(message);
  });

  test("warns that the workflow may have started when n8n does not answer", async () => {
    n8nReply = async () => {
      await Bun.sleep(500);
      return Response.json({});
    };
    expect((await approve(undefined, 50)).status).toBe(502);
    expect((await stored()).errorMessage).toContain("may have started");
  });

  test("two approvals at the same moment start one workflow", async () => {
    n8nReply = async () => {
      await Bun.sleep(50);
      return Response.json({ executionId: "run-1" });
    };
    // Open the connections first, or the approvals reach the database one by one.
    await Promise.all(Array.from({ length: 10 }, stored));
    const replies = await Promise.all(Array.from({ length: 10 }, () => approve()));
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    expect(calls).toBe(1);
  });

  test("a sent fix cannot be sent again", async () => {
    await approve();
    expect((await approve()).status).toBe(404);
    expect(calls).toBe(1);
  });

  test("a fix left queued by a crash can be sent again, but not while it is being sent", async () => {
    const queuedSince = (approvedAt: Date) =>
      db.update(schema.remediations).set({ state: "queued", approvedAt }).where(eq(schema.remediations.id, id));

    await queuedSince(new Date());
    expect((await approve()).status).toBe(404);
    await queuedSince(new Date(Date.now() - 5 * 60_000));
    expect((await approve()).status).toBe(200);
  });
});
