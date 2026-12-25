import { browser } from "$app/environment";

const API_BASE = (import.meta.env.VITE_PUBLIC_API_URL as string | undefined) ??
  (browser ? "http://localhost:4000" : "http://api:4000");

const WS_BASE = (import.meta.env.VITE_PUBLIC_WS_URL as string | undefined) ??
  (browser ? "ws://localhost:4000/ws" : "ws://api:4000/ws");

let _token: string | null = null;

export function setToken(t: string | null): void {
  _token = t;
  if (browser) {
    if (t) localStorage.setItem("sentinel.token", t);
    else localStorage.removeItem("sentinel.token");
  }
}

export function getToken(): string | null {
  if (_token) return _token;
  if (browser) _token = localStorage.getItem("sentinel.token");
  return _token;
}

// Pages load their data in parallel, so they share one login.
let _login: Promise<string | null> | null = null;

function login(): Promise<string | null> {
  _login ??= api
    .devLogin("analyst", "analyst")
    .catch(() => null)
    .finally(() => {
      _login = null;
    });
  return _login;
}

async function send(path: string, init: RequestInit | undefined, token: string | null): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${API_BASE}${path}`, { ...init, headers });
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken() ?? (browser ? await login() : null);
  let res = await send(path, init, token);
  if (res.status === 401) {
    // The saved token has expired. Another request may already have replaced it.
    const current = getToken();
    const fresh = current !== token ? current : await login();
    if (fresh) res = await send(path, init, fresh);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`API ${res.status}: ${body}`);
  }
  return (await res.json()) as T;
}

export interface Policy {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  rules: { conditions: Array<{ field: string; op: string; value: unknown }>; action: string };
  tags?: string[];
}

export const api = {
  async devLogin(username: string, role: "admin" | "analyst" | "viewer" = "analyst") {
    const res = await fetch(`${API_BASE}/v1/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "dev", role }),
    });
    if (!res.ok) throw new Error(`login failed: ${res.status}`);
    const body = (await res.json()) as { token: string };
    setToken(body.token);
    return body.token;
  },

  summary: () => request<{
    overall: Record<string, number | string | null>;
    topRisks: Array<Record<string, unknown>>;
    byEcosystem: Array<{ ecosystem: string; components: number; vulnerabilities: number }>;
  }>(`/v1/metrics/summary`),

  listProjects: () => request<{ projects: Array<{ id: string; slug: string; name: string; description?: string; createdAt: string }> }>(`/v1/projects`),

  createProject: (body: { slug: string; name: string; repoUrl: string }) =>
    request<unknown>(`/v1/projects`, { method: "POST", body: JSON.stringify(body) }),

  listPolicies: () => request<{ policies: Policy[] }>(`/v1/policies`),

  getProject: (slug: string) => request<{ project: Record<string, unknown> }>(`/v1/projects/${slug}`),

  listScans: (slug: string) => request<{ scans: Array<Record<string, unknown>> }>(`/v1/projects/${slug}/scans`),

  getScan: (id: string) => request<{ scan: Record<string, unknown> }>(`/v1/scans/${id}`),

  getVulns: (id: string) => request<{ vulnerabilities: Array<Record<string, unknown>> }>(`/v1/scans/${id}/vulnerabilities`),

  getComponents: (id: string) => request<{ components: Array<Record<string, unknown>> }>(`/v1/scans/${id}/components`),

  triggerScan: (body: { projectSlug: string; workDir: string; gitRef?: string; commitSha?: string }) =>
    request<{ scan: Record<string, unknown> }>(`/v1/scans`, {
      method: "POST",
      body: JSON.stringify({ ...body, kind: "full", triggeredBy: "web" }),
    }),

  listRemediations: () => request<{ remediations: Array<Record<string, unknown>> }>(`/v1/remediations`),

  approveRemediation: (id: string, approvedBy: string) =>
    request<{ remediation: Record<string, unknown> }>(`/v1/remediations/${id}/approve`, {
      method: "POST",
      body: JSON.stringify({ approvedBy }),
    }),

  similaritySearch: (query: string, topK = 20, ecosystem?: string) =>
    request<{ results: Array<Record<string, unknown>> }>(`/v1/search/similar`, {
      method: "POST",
      body: JSON.stringify({ query, topK, ecosystem }),
    }),
};

export interface WsMessage {
  topic: string;
  message: { kind: string; payload?: Record<string, unknown>; scanId?: string; scan?: Record<string, unknown> };
}

export function openWs(topics: string[], onMessage: (m: WsMessage) => void): { close(): void } {
  if (!browser) return { close() {} };
  let ws: WebSocket | null = null;
  let retries = 0;
  let closed = false;

  const connect = async () => {
    const token = getToken() ?? (await login());
    if (!token || closed) return;
    ws = new WebSocket(
      `${WS_BASE}?token=${encodeURIComponent(token)}&topics=${encodeURIComponent(topics.join(","))}`,
    );
    ws.onmessage = (evt) => {
      try {
        onMessage(JSON.parse(evt.data as string) as WsMessage);
      } catch {
        // ignore malformed
      }
    };
    ws.onclose = () => {
      if (closed) return;
      retries += 1;
      const delay = Math.min(30_000, 1000 * 2 ** retries);
      setTimeout(() => void connect(), delay);
    };
  };

  void connect();
  return {
    close() {
      closed = true;
      ws?.close();
    },
  };
}
