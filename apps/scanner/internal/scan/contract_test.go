package scan

import (
	"context"
	"encoding/json"
	"flag"
	"os"
	"testing"
)

var update = flag.Bool("update", false, "rewrite testdata/result.json")

// testdata/result.json is also read by apps/api/test/scanner-contract.test.ts,
// so a change to the scanner's reply that the API cannot read fails a test.
func TestResultContract(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "package.json", `{"dependencies": {"lodash": "4.17.11", "left-pad": "latest"}}`)
	engine := NewEngine(EngineConfig{WorkDir: dir, MaxConcurrent: 1})
	result, err := engine.Scan(context.Background(), Request{
		ProjectID: "proj-1",
		ScanID:    "11111111-1111-1111-1111-111111111111",
		WorkDir:   dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	result.SBOMContent = "{}" // holds the time of the scan
	result.DurationMs = 0
	got, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')

	const golden = "testdata/result.json"
	if *update {
		if err := os.WriteFile(golden, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(golden)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("scanner reply changed; run with -update and check the API test\ngot:\n%s", got)
	}
}
