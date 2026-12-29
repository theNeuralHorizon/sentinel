package scan

import (
	"context"
	"slices"
	"strings"
	"testing"
)

func TestScopedNpmPackagesKeepTheirScope(t *testing.T) {
	tests := map[string]map[string]string{
		"package.json": {"package.json": `{"dependencies": {"@types/lodash": "4.17.15"}}`},
		"lock file":    {"package-lock.json": `{"lockfileVersion": 3, "packages": {"": {}, "node_modules/@types/lodash": {"version": "4.17.15"}}}`},
	}
	for name, files := range tests {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			for file, content := range files {
				writeFile(t, dir, file, content)
			}
			res, err := NewEngine(EngineConfig{}).Scan(context.Background(), Request{WorkDir: dir})
			if err != nil {
				t.Fatal(err)
			}
			if len(res.Components) != 1 {
				t.Fatalf("got %v", res.Components)
			}
			c := res.Components[0]
			if c.Name != "@types/lodash" || c.Purl != "pkg:npm/%40types/lodash@4.17.15" {
				t.Errorf("got %s, %s", c.Name, c.Purl)
			}
			// lodash 4.17.15 is vulnerable. Its type definitions are not.
			if len(res.Vulnerabilities) != 0 {
				t.Errorf("got %v", res.Vulnerabilities)
			}
			if !strings.Contains(res.SBOMContent, `"group": "@types",`) || !strings.Contains(res.SBOMContent, `"name": "lodash",`) {
				t.Errorf("scope missing from the SBOM: %s", res.SBOMContent)
			}
		})
	}
}

func TestByteOrderMarkIsIgnored(t *testing.T) {
	tests := []struct{ file, content, want string }{
		{"package.json", `{"dependencies": {"lodash": "4.17.21"}}`, "pkg:npm/lodash@4.17.21"},
		{"package-lock.json", `{"lockfileVersion": 3, "packages": {"node_modules/lodash": {"version": "4.17.21"}}}`, "pkg:npm/lodash@4.17.21"},
		{"requirements.txt", "requests==2.31.0\n", "pkg:pypi/requests@2.31.0"},
		{".mcp.json", `{"mcpServers": {"docs": {"version": "1.0.0"}}}`, "pkg:mcp/docs@1.0.0"},
	}
	for _, tc := range tests {
		t.Run(tc.file, func(t *testing.T) {
			got := scanPurls(t, map[string]string{tc.file: "\ufeff" + tc.content})
			if !slices.Equal(got, []string{tc.want}) {
				t.Errorf("got %v, want %s", got, tc.want)
			}
		})
	}
}
