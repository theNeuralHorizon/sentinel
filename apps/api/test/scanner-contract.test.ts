import { afterEach, describe, expect, test } from "bun:test";
import { ScannerClient } from "../src/services/scanner";

// The scanner's own test keeps this file equal to what it really sends.
const reply = Bun.file(
  new URL("../../scanner/internal/scan/testdata/result.json", import.meta.url),
);
const request = {
  scanId: "11111111-1111-1111-1111-111111111111",
  projectId: "22222222-2222-2222-2222-222222222222",
  workDir: "/workspace",
  kind: "full" as const,
  triggeredBy: "test",
};

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

function scannerReplying(body: () => Response | Promise<Response>): ScannerClient {
  server = Bun.serve({ port: 0, fetch: body });
  return new ScannerClient(server.url.href);
}

describe("ScannerClient", () => {
  test("reads a reply that has a vulnerability and an unpinned dependency", async () => {
    const result = await scannerReplying(async () => Response.json(await reply.json())).scan(request);
    expect(result.vulnerabilities).toHaveLength(1);
    expect(result.vulnerabilities[0]).toMatchObject({
      componentPurl: "pkg:npm/lodash@4.17.11",
      severity: "high",
      fixedVersions: ["4.17.21"],
    });
    expect(result.components.map((c) => c.version).sort()).toEqual(["", "4.17.11"]);
    expect(result.components[0]!.directDependents).toEqual([]);
  });

  test("names the field when the reply has the wrong shape", async () => {
    const client = scannerReplying(() => Response.json({ status: "completed" }));
    await expect(client.scan(request)).rejects.toThrow("vulnerabilities");
  });
});
