import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("api base URL", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("VITE_PUBLIC_API_URL", "https://api.example.test");
    fetchMock.mockReset().mockImplementation(async () => Response.json({ policies: [] }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("loads policies from the configured API", async () => {
    const { api } = await import("./api");
    await api.listPolicies();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.example.test/v1/policies");
  });

  it("creates projects on the configured API", async () => {
    const { api } = await import("./api");
    const project = { slug: "demo", name: "Demo", repoUrl: "" };
    await api.createProject(project);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.example.test/v1/projects");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual(project);
  });

  it("surfaces API failures", async () => {
    fetchMock.mockImplementation(async () => new Response("nope", { status: 500 }));
    const { api } = await import("./api");
    await expect(api.listPolicies()).rejects.toThrow("API 500: nope");
  });
});
