package scan

import (
	"context"
	"io/fs"
	"path/filepath"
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
// lock file higher up. Reading their package.json as well would report the
// lowest version of each range next to the version that is installed.
// A folder with a lock of its own is read anyway.
// A lock that cannot be read is left for the npm detector to report.
func npmWorkspaces(folders []string) map[string]struct{} {
	covered := make(map[string]struct{})
	var own []string
	for _, folder := range folders {
		lock, err := readNpmLock(folder)
		if err == nil && lock == nil {
			continue
		}
		own = append(own, folder)
		if err != nil {
			continue
		}
		for _, workspace := range lock.workspaces {
			covered[filepath.Join(folder, filepath.FromSlash(workspace))] = struct{}{}
		}
	}
	for _, folder := range own {
		delete(covered, folder)
	}
	return covered
}
