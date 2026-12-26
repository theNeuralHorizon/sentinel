package scan

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

// lockedPackage is one package a lock file says is installed.
type lockedPackage struct {
	name      string
	version   string
	resolved  string
	integrity string
	license   string
}

// npmLock is what we need from any lock file of the npm registry's clients.
type npmLock struct {
	packages []lockedPackage
	// Folders, relative to the lock, whose dependencies this lock resolves.
	workspaces []string
}

// npmLockReaders is in order of preference, for folders that hold several.
var npmLockReaders = []struct {
	file  string
	parse func(b []byte, folder string) (npmLock, error)
}{
	{"package-lock.json", parsePackageLock},
	{"pnpm-lock.yaml", parsePnpmLock},
	{"yarn.lock", parseYarnLock},
	{"bun.lock", parseBunLock},
}

// readNpmLock returns nil when the folder has no lock file.
func readNpmLock(folder string) (*npmLock, error) {
	for _, reader := range npmLockReaders {
		b, err := os.ReadFile(filepath.Join(folder, reader.file))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if len(bytes.TrimSpace(b)) == 0 {
			continue // An empty yarn.lock only marks the top of a Yarn project.
		}
		b = bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
		lock, err := reader.parse(b, folder)
		if err != nil {
			return nil, fmt.Errorf("parse %s: %w", reader.file, err)
		}
		return &lock, nil
	}
	return nil, nil
}

// isLocalSource reports whether a package comes from the project's own files.
func isLocalSource(version string) bool {
	for _, prefix := range []string{"workspace:", "link:", "file:", "portal:"} {
		if strings.HasPrefix(version, prefix) {
			return true
		}
	}
	return false
}

// isNotFromNpm also covers Node.js itself, which pnpm can lock as a tool.
func isNotFromNpm(version string) bool {
	return isLocalSource(version) ||
		strings.HasPrefix(version, "runtime:") || strings.HasPrefix(version, "tool:")
}

// splitNameVersion splits "name@version" and "@scope/name@version".
func splitNameVersion(s string) (name, version string, ok bool) {
	if s == "" {
		return "", "", false
	}
	at := strings.Index(s[1:], "@")
	if at < 0 || at+2 >= len(s) {
		return "", "", false
	}
	return s[:at+1], s[at+2:], true
}

// Matches a whole string, or a comma that JSON does not allow. Strings come
// first, so a comma inside one is left alone.
var trailingComma = regexp.MustCompile(`"(?:[^"\\]|\\.)*"|,\s*[}\]]`)

// withoutTrailingCommas makes plain JSON of what Bun and pnpm write.
func withoutTrailingCommas(b []byte) []byte {
	return trailingComma.ReplaceAllFunc(b, func(m []byte) []byte {
		if m[0] == ',' {
			return m[len(m)-1:]
		}
		return m
	})
}

// ---------------- package-lock.json -----------------------------------------

type packageLockV1Entry struct {
	Version      string                        `json:"version"`
	Resolved     string                        `json:"resolved"`
	Integrity    string                        `json:"integrity"`
	Dependencies map[string]packageLockV1Entry `json:"dependencies"`
}

func parsePackageLock(b []byte, _ string) (npmLock, error) {
	var raw struct {
		// Versions 2 and 3.
		Packages map[string]struct {
			Name      string          `json:"name"`
			Version   string          `json:"version"`
			Resolved  string          `json:"resolved"`
			Integrity string          `json:"integrity"`
			License   json.RawMessage `json:"license"`
			Link      bool            `json:"link"`
		} `json:"packages"`
		// Version 1, written by npm 6 and older.
		Dependencies map[string]packageLockV1Entry `json:"dependencies"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return npmLock{}, err
	}
	var lock npmLock
	if raw.Packages == nil {
		lock.addV1(raw.Dependencies)
		return lock, nil
	}
	for key, pkg := range raw.Packages {
		// The key is where npm puts the package, such as "node_modules/@scope/foo"
		// or "node_modules/bar/node_modules/foo". A key without node_modules, or
		// a link to one, is a workspace: the project's own code.
		at := strings.LastIndex(key, "node_modules/")
		if at < 0 {
			if key != "" {
				lock.workspaces = append(lock.workspaces, key)
			}
			continue
		}
		name := key[at+len("node_modules/"):]
		if pkg.Name != "" {
			name = pkg.Name // Installed under another name.
		}
		if pkg.Link || name == "" {
			continue
		}
		lock.packages = append(lock.packages, lockedPackage{
			name: name, version: pkg.Version, resolved: pkg.Resolved,
			integrity: pkg.Integrity, license: parseNpmLicense(pkg.License),
		})
	}
	return lock, nil
}

func (l *npmLock) addV1(deps map[string]packageLockV1Entry) {
	for name, dep := range deps {
		version := dep.Version
		if alias, ok := strings.CutPrefix(version, "npm:"); ok {
			if realName, realVersion, ok := splitNameVersion(alias); ok {
				name, version = realName, realVersion
			}
		}
		if !isLocalSource(version) {
			l.packages = append(l.packages, lockedPackage{
				name: name, version: version, resolved: dep.Resolved, integrity: dep.Integrity,
			})
		}
		l.addV1(dep.Dependencies)
	}
}

// ---------------- pnpm-lock.yaml --------------------------------------------

// parsePnpmLock reads every document in the file. Recent versions of pnpm put
// their own packages in a first one and the project's in a second, which since
// lockfile 13 is JSON. An entry it does not understand is an error, because
// leaving it out would look like a clean result.
func parsePnpmLock(b []byte, _ string) (npmLock, error) {
	var all npmLock
	for _, document := range strings.Split("\n"+string(b), "\n---\n") {
		document = strings.TrimLeft(document, "\n")
		if strings.TrimSpace(document) == "" {
			continue
		}
		parse := parsePnpmYAML
		if document[0] == '{' {
			parse = parsePnpmJSON
		}
		lock, err := parse(document)
		if err != nil {
			return npmLock{}, err
		}
		all.packages = append(all.packages, lock.packages...)
		all.workspaces = append(all.workspaces, lock.workspaces...)
	}
	return all, nil
}

func parsePnpmJSON(document string) (npmLock, error) {
	var raw struct {
		Projects map[string]json.RawMessage `json:"projects"`
		Packages map[string]json.RawMessage `json:"packages"`
	}
	if err := json.Unmarshal(withoutTrailingCommas([]byte(document)), &raw); err != nil {
		return npmLock{}, err
	}
	if raw.Projects == nil {
		return npmLock{}, errors.New("no projects")
	}
	var lock npmLock
	for folder := range raw.Projects {
		if folder != "." {
			lock.workspaces = append(lock.workspaces, folder)
		}
	}
	for key := range raw.Packages {
		name, version, ok := splitNameVersion(key)
		if !ok {
			return npmLock{}, fmt.Errorf("unexpected package: %s", key)
		}
		if !isNotFromNpm(version) {
			lock.packages = append(lock.packages, lockedPackage{name: name, version: version})
		}
	}
	return lock, nil
}

// parsePnpmYAML reads the two sections it needs line by line. pnpm always writes
// the same layout, so this avoids a YAML dependency.
func parsePnpmYAML(document string) (npmLock, error) {
	var lock npmLock
	var section, version string
	var current *lockedPackage // Entry whose name and version are fields below it.
	finish := func() error {
		if current != nil && (current.name == "" || current.version == "") {
			return fmt.Errorf("package without a name and version: %s", current.resolved)
		}
		if current != nil {
			lock.packages = append(lock.packages, *current)
		}
		current = nil
		return nil
	}
	for _, line := range strings.Split(document, "\n") {
		text := strings.TrimSpace(line)
		if text == "" || strings.HasPrefix(text, "#") {
			continue
		}
		switch indent := len(line) - len(strings.TrimLeft(line, " ")); {
		case indent == 0:
			if err := finish(); err != nil {
				return npmLock{}, err
			}
			key, value, _ := strings.Cut(text, ":")
			section = key
			if key == "lockfileVersion" {
				version = unquote(strings.TrimSpace(value))
			}
		case indent == 2 && section == "importers":
			key, _ := yamlKey(text)
			if key != "." {
				lock.workspaces = append(lock.workspaces, key)
			}
		case indent == 2 && section == "packages":
			if err := finish(); err != nil {
				return npmLock{}, err
			}
			key, ok := yamlKey(text)
			if !ok {
				return npmLock{}, fmt.Errorf("unexpected line in packages: %s", text)
			}
			name, pkgVersion, ok := splitPnpmKey(key, version)
			switch {
			case strings.HasPrefix(key, "file:") || isNotFromNpm(pkgVersion):
			case ok:
				lock.packages = append(lock.packages, lockedPackage{name: name, version: pkgVersion})
			default:
				current = &lockedPackage{resolved: key}
			}
		case indent == 4 && current != nil:
			key, value, _ := strings.Cut(text, ":")
			switch key {
			case "name":
				current.name = unquote(strings.TrimSpace(value))
			case "version":
				current.version = unquote(strings.TrimSpace(value))
			}
		}
	}
	if version == "" {
		return npmLock{}, errors.New("no lockfileVersion")
	}
	return lock, finish()
}

// splitPnpmKey understands "/name/1.0.0_peer" (lockfile 5), "/name@1.0.0(peer)"
// (6) and "name@1.0.0" (9).
func splitPnpmKey(key, lockfileVersion string) (name, version string, ok bool) {
	key, _, _ = strings.Cut(key, "(")
	if strings.HasPrefix(lockfileVersion, "5") {
		rest, isRegistry := strings.CutPrefix(key, "/")
		slash := strings.LastIndex(rest, "/")
		if !isRegistry || slash < 0 {
			return "", "", false
		}
		version, _, _ = strings.Cut(rest[slash+1:], "_")
		return rest[:slash], version, version != ""
	}
	rest, isRegistry := strings.CutPrefix(key, "/")
	if strings.HasPrefix(lockfileVersion, "6") && !isRegistry {
		return "", "", false
	}
	return splitNameVersion(rest)
}

// yamlKey returns the key of a "key:" or "key: value" line.
func yamlKey(text string) (string, bool) {
	if text[0] == '\'' || text[0] == '"' {
		end := strings.IndexByte(text[1:], text[0])
		if end < 0 {
			return "", false
		}
		return text[1 : end+1], true
	}
	if key, ok := strings.CutSuffix(text, ":"); ok {
		return key, true
	}
	key, _, ok := strings.Cut(text, ": ")
	return key, ok
}

func unquote(s string) string { return strings.Trim(s, `'"`) }

// ---------------- yarn.lock --------------------------------------------------

// parseYarnLock reads both the format of Yarn 1 and the one of Yarn 2 and later.
func parseYarnLock(b []byte, folder string) (npmLock, error) {
	text := string(b)
	modern := strings.Contains(text, "\n__metadata:")
	if !modern && !strings.Contains(text, "# yarn lockfile v1") {
		return npmLock{}, errors.New("not a known Yarn lock file")
	}
	var lock npmLock
	for _, block := range strings.Split(text, "\n\n") {
		var head, version, resolution, resolved string
		for _, line := range strings.Split(block, "\n") {
			field := strings.TrimSpace(line)
			switch {
			case field == "" || strings.HasPrefix(field, "#"):
			case !strings.HasPrefix(line, " "):
				head = strings.TrimSuffix(field, ":")
			case strings.HasPrefix(line, "   "): // A list inside the entry.
			default:
				key, value, _ := strings.Cut(field, " ")
				value = unquote(value)
				switch strings.TrimSuffix(key, ":") {
				case "version":
					version = value
				case "resolution":
					resolution = value
				case "resolved":
					resolved = value
				}
			}
		}
		if head == "" || head == "__metadata" {
			continue
		}
		// The head lists every range that led here: "a@^1, a@^1.2".
		first, _, _ := strings.Cut(head, ",")
		source := unquote(strings.TrimSpace(first))
		if modern {
			source = resolution
		}
		name, from, ok := splitNameVersion(source)
		if !ok || version == "" {
			return npmLock{}, fmt.Errorf("unexpected entry: %s", head)
		}
		if ws, isWorkspace := strings.CutPrefix(from, "workspace:"); modern && isWorkspace {
			if ws != "." {
				lock.workspaces = append(lock.workspaces, ws)
			}
			continue
		}
		if isLocalSource(from) {
			continue
		}
		if alias, isAlias := strings.CutPrefix(from, "npm:"); isAlias && !modern {
			if realName, _, ok := splitNameVersion(alias); ok {
				name = realName
			}
		}
		lock.packages = append(lock.packages, lockedPackage{name: name, version: version, resolved: resolved})
	}
	if !modern {
		// Yarn 1 does not write its workspaces into the lock.
		workspaces, err := declaredWorkspaces(folder)
		if err != nil {
			return npmLock{}, err
		}
		lock.workspaces = workspaces
	}
	return lock, nil
}

// declaredWorkspaces expands the "workspaces" patterns of a package.json.
func declaredWorkspaces(folder string) ([]string, error) {
	b, err := os.ReadFile(filepath.Join(folder, "package.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var manifest struct {
		Workspaces json.RawMessage `json:"workspaces"`
	}
	if err := json.Unmarshal(b, &manifest); err != nil {
		return nil, fmt.Errorf("package.json: %w", err)
	}
	var patterns []string
	if json.Unmarshal(manifest.Workspaces, &patterns) != nil {
		var object struct {
			Packages []string `json:"packages"`
		}
		if json.Unmarshal(manifest.Workspaces, &object) == nil {
			patterns = object.Packages
		}
	}
	var found []string
	for _, pattern := range patterns {
		if strings.HasPrefix(pattern, "!") {
			continue
		}
		matches, err := filepath.Glob(filepath.Join(folder, filepath.FromSlash(path.Clean(pattern))))
		if err != nil {
			return nil, fmt.Errorf("workspaces in package.json: %w", err)
		}
		for _, match := range matches {
			if rel, err := filepath.Rel(folder, match); err == nil {
				found = append(found, filepath.ToSlash(rel))
			}
		}
	}
	return found, nil
}

// ---------------- bun.lock ---------------------------------------------------

func parseBunLock(b []byte, _ string) (npmLock, error) {
	var raw struct {
		Workspaces map[string]json.RawMessage   `json:"workspaces"`
		Packages   map[string][]json.RawMessage `json:"packages"`
	}
	if err := json.Unmarshal(withoutTrailingCommas(b), &raw); err != nil {
		return npmLock{}, err
	}
	var lock npmLock
	for folder := range raw.Workspaces {
		if folder != "" {
			lock.workspaces = append(lock.workspaces, folder)
		}
	}
	for key, entry := range raw.Packages {
		var id string
		if len(entry) == 0 || json.Unmarshal(entry[0], &id) != nil {
			return npmLock{}, fmt.Errorf("unexpected entry: %s", key)
		}
		name, version, ok := splitNameVersion(id)
		if !ok {
			return npmLock{}, fmt.Errorf("unexpected entry: %s", id)
		}
		if !isLocalSource(version) {
			lock.packages = append(lock.packages, lockedPackage{name: name, version: version})
		}
	}
	return lock, nil
}
