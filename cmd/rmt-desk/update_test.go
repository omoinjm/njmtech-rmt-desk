package main

import "testing"

func TestUpdateAvailable(t *testing.T) {
	cases := []struct {
		current, latest string
		want            bool
	}{
		{"dev", "v1.0.0", true},
		{"", "v1.0.0", true},
		{"v1.0.0", "v1.0.0", false},
		{"v1.0.0", "v1.0.1", true},
		{"v1.0.1", "v1.0.0", false},
		{"v1.2.0", "v1.10.0", true}, // numeric, not lexical
		{"v1.9.0", "v1.10.0", true},
		{"v2.0.0", "v1.9.9", false},
		{"v1.0.0-rc1", "v1.0.0", true},   // release beats its prerelease
		{"v1.0.0", "v1.0.0-rc1", false},  // prerelease does not beat the release
		{"v1.0.0-rc1", "v1.0.0-rc2", true},
		{"v1.0.0", "", false}, // no release info
	}
	for _, c := range cases {
		if got := updateAvailable(c.current, c.latest); got != c.want {
			t.Errorf("updateAvailable(%q, %q) = %v, want %v", c.current, c.latest, got, c.want)
		}
	}
}
