package scan

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestScanOfMonorepo(t *testing.T) {
	const requests = "requests==2.30.0\n"
	tests := []struct {
		name  string
		files map[string]string
		want  []string
	}{
		{
			name: "every ecosystem in its own folder",
			files: map[string]string{
				"web/package.json":          `{"dependencies": {"lodash": "4.17.11"}}`,
				"api/requirements.txt":      requests,
				"services/scan/go.mod":      "module x\n\nrequire golang.org/x/net v0.6.0\n",
				"tools/cli/Cargo.lock":      "[[package]]\nname = \"serde\"\nversion = \"1.0.0\"\n",
				"java/app/pom.xml":          `<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>1</version></dependency></dependencies></project>`,
				"ml/sentinel-ai.json":       `{"models": [{"name": "m", "version": "1"}]}`,
				"agents/.cursor/mcp.json":   `{"mcpServers": {"fs": {"version": "1"}}}`,
				"docs/guide/no-manifest.md": "",
			},
			want: []string{
				"pkg:cargo/serde@1.0.0",
				"pkg:golang/golang.org%2Fx%2Fnet@v0.6.0",
				"pkg:huggingface/m@1",
				"pkg:maven/g/a@1",
				"pkg:mcp/fs@1",
				"pkg:npm/lodash@4.17.11",
				"pkg:pypi/requests@2.30.0",
			},
		},
		{
			name:  "one package used by two projects is reported once",
			files: map[string]string{"a/requirements.txt": requests, "b/requirements.txt": requests},
			want:  []string{"pkg:pypi/requests@2.30.0"},
		},
		{
			name: "installed packages and test data are not dependencies",
			files: map[string]string{
				"node_modules/x/package.json":     `{"dependencies": {"y": "1.0.0"}}`,
				"vendor/x/go.mod":                 "module x\n\nrequire y.z/y v1.0.0\n",
				"venv/lib/site-packages/x/go.mod": "module x\n\nrequire y.z/y v1.0.0\n",
				"test/fixtures/bad/package.json":  `{`,
				"testdata/requirements.txt":       requests,
			},
		},
		{
			name: "a workspace is read from the lock above it, not from its ranges",
			files: map[string]string{
				"package-lock.json": `{"packages": {
					"": {},
					"apps/web": {"version": "1.0.0"},
					"node_modules/web": {"resolved": "apps/web", "link": true},
					"node_modules/lodash": {"version": "4.17.21"},
					"apps/web/node_modules/@scope/old": {"version": "1.0.0"},
					"node_modules/a/node_modules/lodash": {"version": "4.17.11"}
				}}`,
				"apps/web/package.json":   `{"dependencies": {"lodash": "^4.17.0"}}`,
				"apps/other/package.json": `{"dependencies": {"left-pad": "1.3.0", "web": "workspace:*"}}`,
			},
			want: []string{
				"pkg:npm/%40scope/old@1.0.0",
				"pkg:npm/left-pad@1.3.0",
				"pkg:npm/lodash@4.17.11",
				"pkg:npm/lodash@4.17.21",
			},
		},
		{
			name: "a workspace with its own lock is still read",
			files: map[string]string{
				"package-lock.json":          `{"packages": {"apps/web": {}}}`,
				"apps/web/package-lock.json": `{"packages": {"node_modules/lodash": {"version": "4.17.11"}}}`,
			},
			want: []string{"pkg:npm/lodash@4.17.11"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, content := range tt.files {
				writeFile(t, dir, name, content)
			}
			if got := scannedPurls(t, dir); !slices.Equal(got, tt.want) {
				t.Fatalf("got  %v\nwant %v", got, tt.want)
			}
		})
	}
}

func TestScanFollowsALinkOnlyAtTheTop(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "repo/api/requirements.txt", "requests==2.30.0\n")
	if err := os.Symlink(filepath.Join(dir, "repo"), filepath.Join(dir, "repo", "api", "loop")); err != nil {
		t.Skip(err)
	}
	if err := os.Symlink(filepath.Join(dir, "repo"), filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	if got := scannedPurls(t, filepath.Join(dir, "link")); !slices.Equal(got, []string{"pkg:pypi/requests@2.30.0"}) {
		t.Fatalf("got %v", got)
	}
}

func TestScanNamesTheFolderOfABrokenManifest(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "apps/web/package.json", `{`)
	_, err := NewEngine(EngineConfig{}).Scan(context.Background(), Request{ProjectID: "p", WorkDir: dir})
	if err == nil || !strings.Contains(err.Error(), filepath.Join("apps", "web")) {
		t.Fatalf("error %v does not name the folder", err)
	}
}

func TestScanStopsWhenCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := projectFolders(ctx, t.TempDir()); err == nil {
		t.Fatal("kept walking after the request was cancelled")
	}
}

func scannedPurls(t *testing.T, dir string) []string {
	t.Helper()
	result, err := NewEngine(EngineConfig{}).Scan(context.Background(), Request{ProjectID: "p", WorkDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	var purls []string
	for _, c := range result.Components {
		purls = append(purls, c.Purl)
	}
	slices.Sort(purls)
	return purls
}
