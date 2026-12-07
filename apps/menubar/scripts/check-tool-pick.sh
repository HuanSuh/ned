#!/bin/bash
# Pure checks for Sources/Ned/ToolPick.swift (claude/node choice, cache merge, daemon PATH, auto-restart key).
# Compiles ToolPick.swift + selftest/toolpick/main.swift with swiftc into a temp dir and runs that — Ned.app is not
# built or launched, no real node / claude runs.
set -euo pipefail
cd "$(dirname "$0")/.."
out="$(mktemp -d "${TMPDIR:-/tmp}/ned-toolpick.XXXXXX")"
trap 'rm -rf "$out"' EXIT
swiftc -O -o "$out/toolpick" Sources/Ned/ToolPick.swift selftest/toolpick/main.swift
"$out/toolpick"
