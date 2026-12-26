package scan

import (
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// Folders that say nothing about what a project depends on: installed copies of
// other people's packages, git's own data, and test data. Test data often holds
// manifests that are broken on purpose, which would fail the whole scan.
var skippedFolders = map[string]struct{}{
	".git":          {},
	"node_modules":  {},
	"site-packages": {},
	"vendor":        {},
	"testdata":      {},
	"fixtures":      {},
	"__fixtures__":  {},
}

// projectFolders lists root and every folder below it that can hold a manifest.
// Links are not followed, so a link that points back up cannot loop.
func projectFolders(ctx context.Context, root string) ([]string, error) {
	// WalkDir does not enter a root that is itself a link.
	resolved, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	var folders []string
	err = filepath.WalkDir(resolved, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !entry.IsDir() {
			return nil
		}
		if _, skip := skippedFolders[entry.Name()]; skip && path != resolved {
			return filepath.SkipDir
		}
		folders = append(folders, path)
		return nil
	})
	return folders, err
}

// npmWorkspaces returns the folders whose packages are already resolved by a
// package-lock.json higher up. Reading their package.json as well would report
// the lowest version of each range next to the version that is installed.
// A lock that cannot be read is left for the npm detector to report.
func npmWorkspaces(folders []string) map[string]struct{} {
	covered := make(map[string]struct{})
	for _, folder := range folders {
		b, err := os.ReadFile(filepath.Join(folder, "package-lock.json"))
		if err != nil {
			continue
		}
		var lock npmPackageLock
		if json.Unmarshal(b, &lock) != nil {
			continue
		}
		for key := range lock.Packages {
			if key != "" && !strings.Contains(key, "node_modules/") {
				covered[filepath.Join(folder, filepath.FromSlash(key))] = struct{}{}
			}
		}
	}
	return covered
}

func hasNpmLock(folder string) bool {
	_, err := os.Stat(filepath.Join(folder, "package-lock.json"))
	return err == nil
}
