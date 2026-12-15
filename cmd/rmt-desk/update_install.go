package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

func installRelease(ctx context.Context, release releaseInfo) error {
	installer, err := installerName()
	if err != nil {
		return err
	}
	asset := findAsset(release, installer)
	checksums := findAsset(release, "SHA256SUMS")
	if asset.DownloadURL == "" || checksums.DownloadURL == "" {
		return errors.New("release is missing installer or checksum")
	}

	dir, err := os.MkdirTemp("", "rmt-desk-update-*")
	if err != nil {
		return err
	}
	keep := runtime.GOOS == "windows" || runtime.GOOS == "darwin"
	if !keep {
		defer os.RemoveAll(dir)
	}
	installerPath := filepath.Join(dir, installer)
	checksumPath := filepath.Join(dir, "SHA256SUMS")
	if err := downloadAsset(ctx, asset, installerPath); err != nil {
		return err
	}
	if err := downloadAsset(ctx, checksums, checksumPath); err != nil {
		return err
	}
	if err := verifyChecksum(installerPath, checksumPath, installer); err != nil {
		return err
	}

	switch runtime.GOOS {
	case "windows":
		return startWindowsInstaller(installerPath)
	case "darwin":
		return startMacOSInstaller(installerPath, dir)
	default:
		return installLinuxPackage(ctx, installerPath)
	}
}

func installerName() (string, error) {
	switch runtime.GOOS {
	case "windows":
		return "rmt-desk_windows_" + runtime.GOARCH + "_setup.exe", nil
	case "darwin":
		return "rmt-desk_macos_universal.dmg", nil
	case "linux":
		arch := runtime.GOARCH
		switch {
		case commandExists("dpkg"):
			return "rmt-desk_linux_" + arch + ".deb", nil
		case commandExists("rpm"):
			return "rmt-desk_linux_" + arch + ".rpm", nil
		default:
			return "", errors.New("automatic updates are unavailable: no .deb or .rpm package manager found")
		}
	default:
		return "", fmt.Errorf("automatic updates are unavailable on %s", runtime.GOOS)
	}
}

func findAsset(release releaseInfo, name string) releaseAsset {
	for _, asset := range release.Assets {
		if asset.Name == name {
			return asset
		}
	}
	return releaseAsset{}
}

func downloadAsset(ctx context.Context, asset releaseAsset, destination string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, asset.DownloadURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/octet-stream")
	req.Header.Set("User-Agent", "rmt-desk")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("downloading %s: GitHub returned %s", asset.Name, resp.Status)
	}
	f, err := os.OpenFile(destination, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o700)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(f, resp.Body)
	closeErr := f.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func verifyChecksum(path, checksumPath, name string) error {
	f, err := os.Open(checksumPath)
	if err != nil {
		return err
	}
	defer f.Close()
	var expected string
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) >= 2 && strings.TrimPrefix(fields[1], "*") == name {
			expected = fields[0]
			break
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if expected == "" {
		return fmt.Errorf("checksum for %s is missing", name)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	if !strings.EqualFold(expected, hex.EncodeToString(sum[:])) {
		return fmt.Errorf("checksum verification failed for %s", name)
	}
	return nil
}

func startWindowsInstaller(path string) error {
	cmd := exec.Command(path, "/S")
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func startMacOSInstaller(dmg, dir string) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	marker := ".app/Contents/"
	i := strings.Index(executable, marker)
	if i < 0 {
		return errors.New("automatic updates require an installed macOS app bundle")
	}
	appPath := executable[:i+len(".app")]
	mountPath := filepath.Join(dir, "mount")
	if err := os.Mkdir(mountPath, 0o700); err != nil {
		return err
	}
	scriptPath := filepath.Join(dir, "update.sh")
	script := fmt.Sprintf(`#!/bin/sh
while kill -0 %d 2>/dev/null; do sleep 1; done
hdiutil attach -nobrowse -readonly -mountpoint %s %s >/dev/null
rm -rf %s
ditto %s %s
hdiutil detach %s >/dev/null
rm -rf %s
`, os.Getpid(), shellQuote(mountPath), shellQuote(dmg), shellQuote(appPath),
		shellQuote(filepath.Join(mountPath, "rmt-desk.app")), shellQuote(appPath),
		shellQuote(mountPath), shellQuote(dir))
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		return err
	}
	cmd := exec.Command("sh", scriptPath)
	return cmd.Start()
}

func installLinuxPackage(ctx context.Context, path string) error {
	if !commandExists("pkexec") {
		return errors.New("automatic updates are unavailable: pkexec is not installed")
	}
	var args []string
	if strings.HasSuffix(path, ".deb") {
		args = []string{"dpkg", "--install", path}
	} else {
		args = []string{"rpm", "--upgrade", path}
	}
	return exec.CommandContext(ctx, "pkexec", args...).Run()
}

func commandExists(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}
