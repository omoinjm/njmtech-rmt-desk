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
		{"v1.0.0-rc1", "v1.0.0", true},  // release beats its prerelease
		{"v1.0.0", "v1.0.0-rc1", false}, // prerelease does not beat the release
		{"v1.0.0-rc1", "v1.0.0-rc2", true},
		{"v1.0.0-beta.9", "v1.0.0-beta.10", true},
		{"v1.0.0", "", false}, // no release info
	}
	for _, c := range cases {
		if got := updateAvailable(c.current, c.latest); got != c.want {
			t.Errorf("updateAvailable(%q, %q) = %v, want %v", c.current, c.latest, got, c.want)
		}
	}
}

func TestNewestRelease(t *testing.T) {
	got, ok := newestRelease([]releaseInfo{
		{TagName: "v1.0.0", Body: "stable"},
		{TagName: "v1.1.0-beta.10", Body: "new beta"},
		{TagName: "v1.1.0-beta.9", Body: "old beta"},
		{TagName: "v2.0.0", Draft: true},
	})
	if !ok {
		t.Fatal("newestRelease returned no release")
	}
	if got.TagName != "v1.1.0-beta.10" {
		t.Fatalf("newestRelease tag = %q, want v1.1.0-beta.10", got.TagName)
	}
}

func TestNewestStableRelease(t *testing.T) {
	got, ok := newestStableRelease([]releaseInfo{
		{TagName: "v1.1.0", Prerelease: true},
		{TagName: "v1.0.0"},
	})
	if !ok {
		t.Fatal("newestStableRelease returned no release")
	}
	if got.TagName != "v1.0.0" {
		t.Fatalf("newestStableRelease tag = %q, want v1.0.0", got.TagName)
	}
}
