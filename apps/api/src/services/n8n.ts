import { logger } from "../logger";

// Minimal n8n client. Only what the remediation flow needs.
export interface N8nConfig {
  baseUrl: string;
  apiKey?: string;
  webhookBase?: string;
}

export class N8nClient {
  constructor(
    private readonly cfg: N8nConfig,
    private readonly timeoutMs = 15_000,
  ) {}

  // The errors thrown here are shown to the person who approved the fix.
  async triggerWebhook(workflow: string, payload: unknown): Promise<{ executionId: string }> {
    if (!this.cfg.baseUrl && !this.cfg.webhookBase) {
      throw new Error("n8n is not configured. Set N8N_URL on the API.");
    }
    // Treat empty string as "not configured" — `??` would keep "" and break
    // the URL builder. Fall through to baseUrl/webhook in that case.
    const configured = this.cfg.webhookBase && this.cfg.webhookBase.length > 0
      ? this.cfg.webhookBase
      : `${this.cfg.baseUrl.replace(/\/$/, "")}/webhook`;
    const url = `${configured.replace(/\/$/, "")}/${workflow}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.cfg.apiKey ? { "X-N8N-API-KEY": this.cfg.apiKey } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    }).catch((err: unknown) => {
      logger.warn({ err, workflow }, "n8n request failed");
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new Error("n8n did not answer in time. The workflow may have started, so check n8n before you retry.");
      }
      throw new Error("Could not reach n8n. Check that it is running and that N8N_URL is right.");
    });
    if (res.status === 404) {
      throw new Error(`n8n has no active workflow "${workflow}". Import or create it in n8n, then activate it.`);
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`n8n answered ${res.status}: ${text.slice(0, 300)}`);
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { executionId: String(body.executionId ?? "") };
  }

  async listWorkflows(): Promise<Array<{ id: string; name: string; active: boolean }>> {
    if (!this.cfg.apiKey) {
      logger.warn("no n8n api key configured; returning empty list");
      return [];
    }
    const url = `${this.cfg.baseUrl.replace(/\/$/, "")}/api/v1/workflows`;
    const res = await fetch(url, { headers: { "X-N8N-API-KEY": this.cfg.apiKey } });
    if (!res.ok) {
      throw new Error(`n8n workflows ${res.status}`);
    }
    const body = (await res.json()) as { data: Array<{ id: string; name: string; active: boolean }> };
    return body.data ?? [];
  }
}
