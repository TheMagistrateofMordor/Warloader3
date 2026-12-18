#!/bin/sh
# Launcher for the packaged app: runs it with Arch's Electron 44.
# Extra Electron flags (e.g. --ozone-platform-hint=auto) go in ~/.config/electron44-flags.conf.
exec electron44 /usr/lib/warloader3 "$@"
