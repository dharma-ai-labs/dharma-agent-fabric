#!/bin/bash
# usage: look.sh <folder with the installed CLI> <label>
set -euo pipefail
root="$1"; label="io.dharma.look.$2"; out="$RUNNER_TEMP/$2.json"; rm -f "$out"
here="$(cd "$(dirname "$0")" && pwd)"; plist="$HOME/Library/LaunchAgents/$label.plist"; mkdir -p "$(dirname "$plist")"
cat > "$plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>$(node -p process.execPath)</string><string>$here/probe.mjs</string><string>$root</string><string>$out</string></array>
<key>RunAtLoad</key><true/></dict></plist>
P
launchctl bootstrap "gui/$(id -u)" "$plist"
for _ in $(seq 1 60); do [ -s "$out" ] && break; sleep 1; done
launchctl bootout "gui/$(id -u)/$label" || true
echo "== $2"; cat "$out"
