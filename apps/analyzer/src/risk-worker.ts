import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Database } from "@sentinel/db";
import { schema } from "@sentinel/db";
import {
  analyzeRisk,
  proposeRemediation,
  pickDriver,
  type LlmDriver,
  type RemediationPlan,
} from "@sentinel/ai";
import { logger } from "./logger";

// The risk worker polls for vulnerabilities that haven't been AI-enriched yet
// and fills in ai_risk_score / exploitability / business_impact / reasoning.
// It also proposes a remediation plan via a second LLM call.

export interface WorkerConfig {
  db: Database;
  concurrency: number;
  batchSize: number;
  intervalMs: number;
  /** Honoured for backwards compatibility, but the driver itself is
   *  picked from env (LLM_PROVIDER + matching key). When false, we pass
   *  `null` and the worker uses the deterministic baseline. */
  runLLM: boolean;
}

export function startRiskWorker(cfg: WorkerConfig): () => void {
  let cancelled = false;

  // Resolve the driver in the background. pickDriver() now returns a
  // Promise (it dynamic-imports the active SDK on first call), so the
  // worker fires up the loop immediately and switches to LLM mode once
  // the SDK has loaded. A misconfigured key surfaces as a warning;
  // the worker stays on the deterministic path.
  let driver: LlmDriver | null = null;
  if (cfg.runLLM) {
    pickDriver()
      .then((d) => {
        driver = d.provider === "none" ? null : d;
        if (driver) logger.info({ provider: driver.provider }, "LLM driver online");
      })
      .catch((err) => {
        logger.warn({ err }, "LLM driver init failed; deterministic fallback only");
      });
  }

  const loop = (async () => {
    while (!cancelled) {
      try {
        await analyseBatch(cfg, driver);
      } catch (err) {
        logger.error({ err }, "risk worker tick failed");
      }
      await new Promise((r) => setTimeout(r, cfg.intervalMs));
    }
  })();

  logger.info({ intervalMs: cfg.intervalMs, runLLM: cfg.runLLM }, "risk worker started");
  return () => {
    cancelled = true;
    void loop;
  };
}

/** Analyse one batch of vulnerabilities that have not been looked at yet. */
export async function analyseBatch(
  cfg: Pick<WorkerConfig, "db" | "batchSize">,
  driver: LlmDriver | null,
): Promise<void> {
  const rows = await cfg.db
    .select({
      vulnerability: schema.vulnerabilities,
      component: schema.components,
    })
    .from(schema.vulnerabilities)
    .innerJoin(
      schema.components,
      eq(schema.components.id, schema.vulnerabilities.componentId),
    )
    .where(
      and(
        isNull(schema.vulnerabilities.aiReasoning),
        eq(schema.vulnerabilities.state, "open"),
      ),
    )
    .limit(cfg.batchSize);

  if (rows.length === 0) {
    return;
  }
  logger.info({ count: rows.length }, "analysing batch");

  await Promise.all(
    rows.map(async ({ vulnerability, component }) => {
      await analyseOne({ db: cfg.db, driver, vulnerability, component });
    }),
  );

  // Recompute scan-level risk_score ONCE per scan touched in this
  // batch — not once per vulnerability. Yesterday's behaviour fired
  // a full PERCENTILE_CONT subquery 40+ times per tick.
  const touchedScans = [...new Set(rows.map((r) => r.vulnerability.scanId))];
  if (touchedScans.length > 0) {
    await cfg.db.execute(sql`
      UPDATE scans s SET risk_score = COALESCE((
        SELECT ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY ai_risk_score))::int
        FROM vulnerabilities WHERE scan_id = s.id
      ), 0)
      WHERE ${inArray(sql`s.id`, touchedScans)}
    `);
  }
}

async function analyseOne({
  db,
  driver,
  vulnerability,
  component,
}: {
  db: Database;
  driver: LlmDriver | null;
  vulnerability: typeof schema.vulnerabilities.$inferSelect;
  component: typeof schema.components.$inferSelect;
}): Promise<void> {
  let ai_risk_score = vulnerability.aiRiskScore ?? 0;
  let exploitability = "theoretical";
  let business_impact = "moderate";
  let reasoning: string;

  if (driver) {
    try {
      const analysis = await analyzeRisk(
        {
          advisoryId: vulnerability.advisoryId,
          summary: vulnerability.summary,
          details: vulnerability.details,
          severity: vulnerability.severity,
          cvssScore: vulnerability.cvssScore,
          cvssVector: vulnerability.cvssVector,
          epssScore: vulnerability.epssScore,
          componentName: component.name,
          componentVersion: component.version,
          componentEcosystem: component.ecosystem,
          componentPurl: component.purl,
          isTransitive: component.isTransitive,
          fixedVersions: vulnerability.fixedVersions,
        },
        { driver },
      );
      ai_risk_score = analysis.ai_risk_score;
      exploitability = analysis.exploitability;
      business_impact = analysis.business_impact;
      reasoning = analysis.reasoning;
    } catch (err) {
      logger.warn({ err, advisory: vulnerability.advisoryId }, "LLM call failed, falling back");
      reasoning = fallbackReasoning(vulnerability, component);
    }
  } else {
    reasoning = fallbackReasoning(vulnerability, component);
  }

  // Propose remediation if fix is available OR severity >= high.
  const shouldPropose =
    vulnerability.fixedVersions.length > 0 ||
    vulnerability.severity === "critical" ||
    vulnerability.severity === "high";

  let plan: RemediationPlan | null = null;
  if (shouldPropose) {
    plan = fallbackPlan(vulnerability);
    if (driver) {
      try {
        plan = await proposeRemediation(
          {
            advisoryId: vulnerability.advisoryId,
            severity: vulnerability.severity,
            aiRiskScore: ai_risk_score,
            exploitability,
            componentName: component.name,
            componentVersion: component.version,
            componentEcosystem: component.ecosystem,
            fixedVersions: vulnerability.fixedVersions,
            licenseRisk: component.licenseRisk,
            hasSlack: true,
            hasPagerDuty: true,
            hasIssueTracker: true,
          },
          { driver },
        );
      } catch (err) {
        logger.warn({ err, vuln: vulnerability.id }, "LLM remediation failed, falling back");
      }
    }
  }

  // Both writes land together, and only for the first worker to get here. A
  // crash cannot leave an analysed vulnerability without its remediation, and
  // two workers on the same row cannot propose it twice.
  await db.transaction(async (tx) => {
    const claimed = await tx
      .update(schema.vulnerabilities)
      .set({
        aiRiskScore: ai_risk_score,
        exploitability,
        businessImpact: business_impact,
        aiReasoning: reasoning,
      })
      .where(
        and(
          eq(schema.vulnerabilities.id, vulnerability.id),
          isNull(schema.vulnerabilities.aiReasoning),
        ),
      )
      .returning({ id: schema.vulnerabilities.id });
    if (claimed.length === 0 || !plan || plan.kind === "none") return;

    await tx.insert(schema.remediations).values({
      vulnerabilityId: vulnerability.id,
      kind: plan.kind,
      state: "proposed",
      workflowId: `sentinel-${plan.kind}`,
      playbook: plan.kind,
      parameters: plan.parameters,
      proposalReasoning: plan.reasoning,
    });
  });
}

function fallbackPlan(v: typeof schema.vulnerabilities.$inferSelect): RemediationPlan {
  const hasFix = v.fixedVersions.length > 0;
  return {
    kind: hasFix ? "pr_bump" : "issue_ticket",
    requires_approval: true,
    parameters: hasFix ? { target_version: v.fixedVersions[0] } : { severity: v.severity },
    reasoning: "Deterministic fallback remediation planner.",
  };
}

function fallbackReasoning(
  v: typeof schema.vulnerabilities.$inferSelect,
  c: typeof schema.components.$inferSelect,
): string {
  const fix = v.fixedVersions.length > 0 ? `Patch available in ${v.fixedVersions.join(", ")}.` : "No patch available.";
  return `Baseline assessment (no LLM available). Severity ${v.severity} affecting ${c.name}@${c.version} (${c.ecosystem}). ${fix}`;
}
