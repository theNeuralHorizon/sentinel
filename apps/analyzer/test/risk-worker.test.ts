// Needs a real Postgres with 0000_init.sql applied. It has its own variable so
// that `bun test` can never write to the database named in .env.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, eq, schema } from "@sentinel/db";
import type { LlmDriver } from "@sentinel/ai";
import { analyseBatch } from "../src/risk-worker";

const url = process.env.SENTINEL_TEST_DATABASE_URL;

const brokenDriver: LlmDriver = {
  provider: "anthropic",
  call: async () => {
    throw new Error("401 invalid x-api-key");
  },
};

describe.skipIf(!url)("analyseBatch", () => {
  const db = createDb(url ?? "postgres://unused@localhost/unused");
  let scanId = "";
  let vulnerabilityId = "";

  beforeEach(async () => {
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
      .values({
        componentId: component!.id,
        scanId: scan!.id,
        advisoryId: "GHSA-test",
        summary: "test",
        severity: "high",
        aiRiskScore: 74,
        fixedVersions: ["4.17.21"],
      })
      .returning();
    scanId = scan!.id;
    vulnerabilityId = vulnerability!.id;
  });

  afterAll(async () => {
    await db.$client.end();
  });

  const remediations = () =>
    db
      .select()
      .from(schema.remediations)
      .where(eq(schema.remediations.vulnerabilityId, vulnerabilityId));

  test("sets the scan's risk score", async () => {
    await analyseBatch({ db, batchSize: 10 }, null);
    const [scan] = await db.select().from(schema.scans).where(eq(schema.scans.id, scanId));
    expect(scan!.riskScore).toBe(74);
  });

  test("still proposes a fix when the AI provider fails", async () => {
    await analyseBatch({ db, batchSize: 10 }, brokenDriver);
    const rows = await remediations();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe("pr_bump");
    expect(rows[0]!.parameters).toEqual({ target_version: "4.17.21" });
  });

  test("two workers on the same vulnerability propose one fix", async () => {
    // Neither worker may write until both have read the row.
    let waiting = 0;
    const bothRead = Promise.withResolvers<void>();
    const driver: LlmDriver = {
      provider: "anthropic",
      call: async () => {
        if (++waiting === 2) bothRead.resolve();
        await bothRead.promise;
        throw new Error("no AI in this test");
      },
    };
    await Promise.all([
      analyseBatch({ db, batchSize: 10 }, driver),
      analyseBatch({ db, batchSize: 10 }, driver),
    ]);
    expect(await remediations()).toHaveLength(1);
  });
});
