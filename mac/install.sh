#!/bin/bash
# Installs the iPhone Health collector on this Mac.
# - Installs libimobiledevice with Homebrew (if missing)
# - Saves your GitHub token in the macOS Keychain
# - Runs the collector every 30 minutes with launchd
set -euo pipefail

REPO="${REPO:-michaeluretzky/iphone-health-dashboard}"
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/.iphone-health"
PLIST="$HOME/Library/LaunchAgents/com.iphonehealth.collector.plist"
PY="$(command -v python3 || true)"

if [ -z "$PY" ]; then
  echo "python3 not found. Install Xcode Command Line Tools: xcode-select --install"; exit 1
fi

if ! command -v ideviceinfo >/dev/null 2>&1 && [ ! -x /opt/homebrew/bin/ideviceinfo ] && [ ! -x /usr/local/bin/ideviceinfo ]; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "Homebrew is needed. Install it from https://brew.sh, then run this again."; exit 1
  fi
  echo "Installing libimobiledevice..."
  brew install libimobiledevice
fi

mkdir -p "$APP_DIR" "$HOME/Library/LaunchAgents"
cp "$HERE/iphone_health.py" "$APP_DIR/iphone_health.py"
printf '{"repo": "%s"}\n' "$REPO" > "$APP_DIR/config.json"

if security find-generic-password -s iphone-health-dashboard -a github >/dev/null 2>&1 && [ "${RESET_TOKEN:-0}" != "1" ]; then
  echo "GitHub token already saved in Keychain. (Run with RESET_TOKEN=1 to replace it.)"
else
  printf "Paste your GitHub token (input is hidden): "
  read -rs TOKEN; echo
  [ -n "$TOKEN" ] || { echo "No token entered."; exit 1; }
  security add-generic-password -U -s iphone-health-dashboard -a github -w "$TOKEN"
  unset TOKEN
  echo "Token saved in Keychain."
fi

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.iphonehealth.collector</string>
  <key>ProgramArguments</key>
  <array><string>$PY</string><string>$APP_DIR/iphone_health.py</string></array>
  <key>StartInterval</key><integer>1800</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StandardOutPath</key><string>$APP_DIR/collector.log</string>
  <key>StandardErrorPath</key><string>$APP_DIR/collector.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo
echo "Installed. Checking your iPhone now..."
"$PY" "$APP_DIR/iphone_health.py" --print || true
echo
echo "The collector runs every 30 minutes. Log: $APP_DIR/collector.log"
echo "Send a reading now:  python3 $APP_DIR/iphone_health.py --force"
echo "Uninstall:           bash $HERE/uninstall.sh"
