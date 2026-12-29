import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import type { Database } from "@sentinel/db";
import { schema } from "@sentinel/db";
import type { N8nClient } from "../services/n8n";
import { publishEvent } from "../services/events";
import { EventSubjects } from "@sentinel/shared";

type Vars = { db: Database; n8n: N8nClient; natsUrl: string };

const remediationsRoute = new Hono<{ Variables: Vars }>();

remediationsRoute.get("/", async (c) => {
  const db = c.get("db");
  const rows = await db
    .select()
    .from(schema.remediations)
    .orderBy(desc(schema.remediations.createdAt))
    .limit(200);
  return c.json({ remediations: rows });
});

// Sending gives up after 15 s, so a fix still "queued" after this long was left
// behind by an API that stopped halfway.
const QUEUED_IS_STUCK_MS = 2 * 60_000;

const ApproveSchema = z.object({
  approvedBy: z.string().min(1),
});

remediationsRoute.post(
  "/:id/approve",
  zValidator("param", z.object({ id: z.string().uuid() })),
  zValidator("json", ApproveSchema),
  async (c) => {
    const db = c.get("db");
    const n8n = c.get("n8n");
    const natsUrl = c.get("natsUrl");
    const { id } = c.req.valid("param");
    const { approvedBy } = c.req.valid("json");

    // One statement checks the state and claims the row, so that two people
    // approving at once cannot start the workflow twice.
    const [updated] = await db
      .update(schema.remediations)
      .set({
        state: "queued",
        approvedBy,
        approvedAt: new Date(),
        errorMessage: null,
      })
      .where(
        and(
          eq(schema.remediations.id, id),
          or(
            inArray(schema.remediations.state, ["proposed", "failed"]),
            and(
              eq(schema.remediations.state, "queued"),
              lt(schema.remediations.approvedAt, new Date(Date.now() - QUEUED_IS_STUCK_MS)),
            ),
          ),
        ),
      )
      .returning();
    if (!updated) return c.json({ error: "not_found_or_already_sent" }, 404);

    await publishEvent(natsUrl, EventSubjects.RemediationApproved, {
      remediationId: id,
      approvedBy,
    });

    // Dispatch immediately. In a more cautious deployment this would go via
    // NATS and a worker; for demo we call n8n from the API for simplicity.
    let executionId: string;
    try {
      const workflow = updated.workflowId ?? `sentinel-${updated.kind}`;
      ({ executionId } = await n8n.triggerWebhook(workflow, {
        remediationId: updated.id,
        vulnerabilityId: updated.vulnerabilityId,
        kind: updated.kind,
        parameters: updated.parameters,
      }));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await db
        .update(schema.remediations)
        .set({ state: "failed", errorMessage: detail })
        .where(eq(schema.remediations.id, id));
      return c.json({ error: "dispatch_failed", detail }, 502);
    }

    const [dispatched] = await db
      .update(schema.remediations)
      .set({ state: "dispatched", executionId, dispatchedAt: new Date() })
      .where(eq(schema.remediations.id, id))
      .returning();

    await publishEvent(natsUrl, EventSubjects.RemediationDispatched, {
      remediationId: id,
      executionId,
    });
    return c.json({ remediation: dispatched });
  },
);

export { remediationsRoute };
