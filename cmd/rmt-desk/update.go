package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// updateRepo is the GitHub repo whose releases this build updates from.
const updateRepo = "omoinjm/njmtech-rmt-desk"

// UpdateInfo is the result of checking GitHub for a newer release.
type UpdateInfo struct {
	Current   string `json:"current"`   // this build's version ("dev" for local builds)
	Latest    string `json:"latest"`    // newest published release tag
	Available bool   `json:"available"` // Latest is newer than Current
	URL       string `json:"url"`       // where to download it
	Notes     string `json:"notes,omitempty"`
}

// CheckUpdate asks GitHub for the latest release and reports whether it is
// newer than this build. It never downloads or installs anything; the UI sends
// the user to the download page with OpenURL.
func (a *App) CheckUpdate() (UpdateInfo, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	tag, notes, err := latestRelease(ctx)
	if err != nil {
		return UpdateInfo{}, err
	}
	return UpdateInfo{
		Current:   version,
		Latest:    tag,
		Available: updateAvailable(version, tag),
		URL:       downloadURL(tag),
		Notes:     notes,
	}, nil
}

func latestRelease(ctx context.Context) (tag, notes string, err error) {
	url := "https://api.github.com/repos/" + updateRepo + "/releases?per_page=100"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", "rmt-desk") // generic: never leak user details
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", "", fmt.Errorf("GitHub returned %s", resp.Status)
	}
	var releases []releaseInfo
	if err := json.NewDecoder(resp.Body).Decode(&releases); err != nil {
		return "", "", err
	}
	r, ok := newestRelease(releases)
	if !ok {
		return "", "", fmt.Errorf("no releases published yet")
	}
	if r.TagName == "" {
		return "", "", fmt.Errorf("release has no tag")
	}
	return r.TagName, strings.TrimSpace(r.Body), nil
}

type releaseInfo struct {
	TagName string `json:"tag_name"`
	Body    string `json:"body"`
	Draft   bool   `json:"draft"`
}

func newestRelease(releases []releaseInfo) (releaseInfo, bool) {
	var newest releaseInfo
	found := false
	for _, release := range releases {
		if release.Draft || release.TagName == "" {
			continue
		}
		if !found || semverLess(newest.TagName, release.TagName) {
			newest, found = release, true
		}
	}
	return newest, found
}

// downloadURL points at the file this platform installs. Asset names carry no
// version, so releases/download/<tag>/<name> resolves to this release.
func downloadURL(tag string) string {
	base := "https://github.com/" + updateRepo + "/releases/download/" + tag
	switch runtime.GOOS {
	case "windows":
		return base + "/rmt-desk_windows_" + runtime.GOARCH + "_setup.exe"
	case "darwin":
		return base + "/rmt-desk_macos_universal.dmg"
	default:
		return "https://github.com/" + updateRepo + "/releases/tag/" + tag // Linux: let the user pick .deb / .rpm / .AppImage
	}
}

// updateAvailable reports whether latest is a newer version than current.
func updateAvailable(current, latest string) bool {
	if latest == "" {
		return false
	}
	if current == "dev" || current == "" {
		return true // a local build; any published release is "newer"
	}
	return semverLess(current, latest)
}

// semverLess compares vX.Y.Z[-pre] tags using SemVer prerelease ordering.
func semverLess(a, b string) bool {
	ac, ap := parseVer(a)
	bc, bp := parseVer(b)
	for i := 0; i < 3; i++ {
		if ac[i] != bc[i] {
			return ac[i] < bc[i]
		}
	}
	if ap == bp {
		return false
	}
	if ap == "" {
		return false // a is the full release; not less than a prerelease
	}
	if bp == "" {
		return true // a is a prerelease; b is the full release
	}
	return prereleaseLess(ap, bp)
}

func prereleaseLess(a, b string) bool {
	aa, bb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(aa) && i < len(bb); i++ {
		if aa[i] == bb[i] {
			continue
		}
		an, aerr := strconv.Atoi(aa[i])
		bn, berr := strconv.Atoi(bb[i])
		switch {
		case aerr == nil && berr == nil:
			return an < bn
		case aerr == nil:
			return true
		case berr == nil:
			return false
		default:
			return aa[i] < bb[i]
		}
	}
	return len(aa) < len(bb)
}

func parseVer(v string) (core [3]int, pre string) {
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		pre = v[i+1:]
		v = v[:i]
	}
	for i, p := range strings.SplitN(v, ".", 3) {
		core[i] = atoiSafe(p)
	}
	return core, pre
}

func atoiSafe(s string) int {
	n, _ := strconv.Atoi(strings.TrimSpace(s))
	return n
}
