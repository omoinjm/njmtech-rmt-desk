#!/usr/bin/env bash
# Builds the web viewer (a static site) into ${1:-dist/web}: the normal UI
# plus cmd/rmt-web compiled to WebAssembly. Serve it over HTTPS (or from
# localhost): WebCodecs and the clipboard need a secure context.
set -euo pipefail
cd "$(dirname "$0")/../.."
out="${1:-dist/web}"
static=internal/viewer/web/static
rm -rf "$out" && mkdir -p "$out"

GOOS=js GOARCH=wasm go build -trimpath -ldflags "-s -w ${LDFLAGS:-}" -o "$out/rmt-web.wasm" ./cmd/rmt-web
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" packaging/web/boot.js "$out/"
cp "$static"/*.js "$static"/*.css "$static"/*.svg "$out/"

# Static hosts (GitHub Pages' CDN + the browser cache) serve these files
# aggressively, so without cache-busting a stale rmt-web.wasm can keep loading
# for minutes after a deploy. Stamp a content version onto the scripts and the
# wasm: index.html is the top-level document, which browsers revalidate on
# reload, so a new ?v= there pulls fresh boot.js/wasm_exec.js, and boot.js then
# fetches the matching wasm. Filenames stay stable (no 404s for cached boot.js).
ver=$(sha256sum "$out/rmt-web.wasm" | cut -c1-12)
sed -i "s|rmt-web\.wasm|rmt-web.wasm?v=$ver|g" "$out/boot.js"
# Version every ES-module import too (e.g. "./session.js" -> "./session.js?v=…"):
# the <script> tags bust boot.js/wasm_exec.js, but the module graph they pull in
# needs its own ?v= or a cached session.js/app.js masks a JS change.
for f in "$out"/*.js; do
  sed -i -E "s@\"(\./[A-Za-z0-9_-]+\.js)\"@\"\1?v=$ver\"@g; s@'(\./[A-Za-z0-9_-]+\.js)'@'\1?v=$ver'@g" "$f"
done

# Same page as the app, with a CSP for WebAssembly + Tailscale (control and
# DERP relays over HTTPS/WSS), booting the WASM node before the UI.
csp="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'"
python3 - "$static/index.html" "$out/index.html" "$csp" "$ver" <<'PY'
import re, sys
src, dst, csp, ver = sys.argv[1:]
s = open(src).read()
s, n1 = re.subn(r'(<meta http-equiv="Content-Security-Policy" content=")[^"]*(">)', lambda m: m[1] + csp + m[2], s)
s, n2 = re.subn(r'<script type="module" src="app.js"></script>',
    f'<script src="wasm_exec.js?v={ver}"></script>\n<script type="module" src="boot.js?v={ver}"></script>', s)
assert n1 == 1 and n2 == 1, "index.html layout changed"
open(dst, "w").write(s)
PY
ls -la "$out"
