package scan

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// A scan that could not look must never be reported as a clean one.
func TestScanFailsWhenItCannotRead(t *testing.T) {
	tests := []struct {
		name    string
		files   map[string]string
		workDir string
		want    string
	}{
		{name: "missing folder", workDir: "nope", want: "no such file"},
		{name: "a file, not a folder", files: map[string]string{"notes": "hi"}, workDir: "notes", want: "is a file"},
		{name: "broken package.json", files: map[string]string{"package.json": `{"dependencies": {`}, want: "package.json"},
		{name: "broken package-lock.json", files: map[string]string{"package-lock.json": `{`}, want: "package-lock.json"},
		{name: "broken MCP config", files: map[string]string{".mcp.json": `{`}, want: ".mcp.json"},
		{name: "requirements.txt is a folder", files: map[string]string{"requirements.txt/x": ""}, want: "requirements.txt"},
		{
			name:  "one broken manifest beside a good one",
			files: map[string]string{"package.json": `{`, "requirements.txt": "pyyaml==5.3.1\n"},
			want:  "package.json",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, content := range tt.files {
				writeFile(t, dir, name, content)
			}
			engine := NewEngine(EngineConfig{WorkDir: dir, MaxConcurrent: 1})
			result, err := engine.Scan(context.Background(), Request{ProjectID: "p", WorkDir: filepath.Join(dir, tt.workDir)})
			if err == nil {
				t.Fatalf("reported %q with %d components", result.Status, result.ComponentCount)
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not mention %q", err, tt.want)
			}
		})
	}
}

func TestScanOfFolderWithoutManifests(t *testing.T) {
	engine := NewEngine(EngineConfig{MaxConcurrent: 1})
	result, err := engine.Scan(context.Background(), Request{ProjectID: "p", WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if result.ComponentCount != 0 {
		t.Fatalf("expected 0 components, got %d", result.ComponentCount)
	}
}
