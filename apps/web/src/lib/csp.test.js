import { afterEach, describe, expect, it, vi } from "vitest";

async function connectSrc() {
  vi.resetModules();
  const { default: config } = await import("../../svelte.config.js");
  return config.kit?.csp?.directives?.["connect-src"] ?? [];
}

describe("content security policy", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("lets the dashboard reach the local Docker API", async () => {
    vi.stubEnv("VITE_PUBLIC_API_URL", "http://localhost:4000");
    vi.stubEnv("VITE_PUBLIC_WS_URL", "ws://localhost:4000/ws");
    expect(await connectSrc()).toEqual([
      "self",
      "https:",
      "wss:",
      "http://localhost:4000",
      "ws://localhost:4000",
    ]);
  });

  it("adds nothing for a deployed https API", async () => {
    vi.stubEnv("VITE_PUBLIC_API_URL", "https://api.example.test");
    vi.stubEnv("VITE_PUBLIC_WS_URL", "wss://api.example.test/ws");
    expect(await connectSrc()).toEqual(["self", "https:", "wss:"]);
  });
});
