#!/bin/bash
# Removes the iPhone Health collector from this Mac.
PLIST="$HOME/Library/LaunchAgents/com.iphonehealth.collector.plist"
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
rm -f "$PLIST"
security delete-generic-password -s iphone-health-dashboard -a github >/dev/null 2>&1 || true
rm -rf "$HOME/.iphone-health"
echo "Removed the collector, its schedule, and the saved token."
