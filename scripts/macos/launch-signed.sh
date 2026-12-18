#!/bin/bash
set -euo pipefail

mount=$(mktemp -d)
mv gpui/target/bundle/Tau.app "$RUNNER_TEMP/input/Tau.app"
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" gpui/target/candidate/*.dmg
trap 'hdiutil detach "$mount"' EXIT
ditto "$mount/Tau.app" gpui/target/bundle/Tau.app
codesign --verify --deep --strict gpui/target/bundle/Tau.app
swift gpui/mac/launch-check.swift
test ! -e "$HOME/Library/Application Support/tau"
