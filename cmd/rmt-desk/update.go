package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// updateRepo is the GitHub repo whose releases this build updates from.
const updateRepo = "omoinjm/njmtech-rmt-desk"

// UpdateInfo is the result of checking GitHub for a newer release.
type UpdateInfo struct {
	Current      string `json:"current"`   // this build's version ("dev" for local builds)
	Latest       string `json:"latest"`    // newest published release tag
	Available    bool   `json:"available"` // Latest is newer than Current
	URL          string `json:"url"`       // where to download it
	Notes        string `json:"notes,omitempty"`
	Installed    bool   `json:"installed,omitempty"`    // installer was started
	InstallError string `json:"installError,omitempty"` // automatic install failed
}

var updateAttempt struct {
	sync.Mutex
	tag string
}

// CheckUpdate asks GitHub for the latest stable release and automatically
// starts its verified installer when this build is older.
func (a *App) CheckUpdate() (UpdateInfo, error) {
	ctx, cancel := context.WithTimeout(a.ctx, 30*time.Minute)
	defer cancel()
	release, err := latestRelease(ctx)
	if err != nil {
		return UpdateInfo{}, err
	}
	info := UpdateInfo{
		Current:   version,
		Latest:    release.TagName,
		Available: updateAvailable(version, release.TagName),
		URL:       downloadURL(release.TagName),
		Notes:     strings.TrimSpace(release.Body),
	}
	if !info.Available || !claimUpdate(release.TagName) {
		return info, nil
	}
	if err := installRelease(ctx, release); err != nil {
		releaseUpdateClaim(release.TagName)
		info.InstallError = err.Error()
	} else {
		info.Installed = true
	}
	return info, nil
}

func claimUpdate(tag string) bool {
	updateAttempt.Lock()
	defer updateAttempt.Unlock()
	if updateAttempt.tag == tag {
		return false
	}
	updateAttempt.tag = tag
	return true
}

func releaseUpdateClaim(tag string) {
	updateAttempt.Lock()
	defer updateAttempt.Unlock()
	if updateAttempt.tag == tag {
		updateAttempt.tag = ""
	}
}

func latestRelease(ctx context.Context) (releaseInfo, error) {
	url := "https://api.github.com/repos/" + updateRepo + "/releases?per_page=100"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return releaseInfo{}, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", "rmt-desk") // generic: never leak user details
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return releaseInfo{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return releaseInfo{}, fmt.Errorf("GitHub returned %s", resp.Status)
	}
	var releases []releaseInfo
	if err := json.NewDecoder(resp.Body).Decode(&releases); err != nil {
		return releaseInfo{}, err
	}
	r, ok := newestStableRelease(releases)
	if !ok {
		return releaseInfo{}, fmt.Errorf("no stable releases published yet")
	}
	return r, nil
}

type releaseInfo struct {
	TagName    string         `json:"tag_name"`
	Body       string         `json:"body"`
	Draft      bool           `json:"draft"`
	Prerelease bool           `json:"prerelease"`
	Assets     []releaseAsset `json:"assets"`
}

type releaseAsset struct {
	Name        string `json:"name"`
	DownloadURL string `json:"browser_download_url"`
}

func newestStableRelease(releases []releaseInfo) (releaseInfo, bool) {
	stable := make([]releaseInfo, 0, len(releases))
	for _, release := range releases {
		if !release.Prerelease {
			stable = append(stable, release)
		}
	}
	return newestRelease(stable)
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
		return "https://github.com/" + updateRepo + "/releases/tag/" + tag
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
