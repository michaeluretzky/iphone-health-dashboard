#!/usr/bin/env python3
"""Read battery and storage details from an iPhone and send them to the dashboard.

Needs libimobiledevice (brew install libimobiledevice). The iPhone must be
connected by USB, or on the same Wi-Fi with "Show this iPhone when on Wi-Fi"
turned on in Finder. It must trust this Mac.

Commands:
  python3 iphone_health.py            read and send (skips if nothing changed)
  python3 iphone_health.py --print    read and print only, do not send
  python3 iphone_health.py --force    read and send even if nothing changed
"""
import json
import os
import plistlib
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

CONFIG_DIR = os.path.expanduser("~/.iphone-health")
CONFIG_FILE = os.path.join(CONFIG_DIR, "config.json")
STATE_FILE = os.path.join(CONFIG_DIR, "last_sent.json")
KEYCHAIN_SERVICE = "iphone-health-dashboard"
MIN_SEND_GAP_SEC = 2 * 3600  # send at least every 2 hours while the phone is reachable

MODEL_NAMES = {
    "iPhone12,1": "iPhone 11", "iPhone12,3": "iPhone 11 Pro", "iPhone12,5": "iPhone 11 Pro Max",
    "iPhone12,8": "iPhone SE (2nd gen)", "iPhone13,1": "iPhone 12 mini", "iPhone13,2": "iPhone 12",
    "iPhone13,3": "iPhone 12 Pro", "iPhone13,4": "iPhone 12 Pro Max", "iPhone14,4": "iPhone 13 mini",
    "iPhone14,5": "iPhone 13", "iPhone14,2": "iPhone 13 Pro", "iPhone14,3": "iPhone 13 Pro Max",
    "iPhone14,6": "iPhone SE (3rd gen)", "iPhone14,7": "iPhone 14", "iPhone14,8": "iPhone 14 Plus",
    "iPhone15,2": "iPhone 14 Pro", "iPhone15,3": "iPhone 14 Pro Max", "iPhone15,4": "iPhone 15",
    "iPhone15,5": "iPhone 15 Plus", "iPhone16,1": "iPhone 15 Pro", "iPhone16,2": "iPhone 15 Pro Max",
    "iPhone17,3": "iPhone 16", "iPhone17,4": "iPhone 16 Plus", "iPhone17,1": "iPhone 16 Pro",
    "iPhone17,2": "iPhone 16 Pro Max", "iPhone17,5": "iPhone 16e",
}


def log(msg):
    print(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {msg}", flush=True)


def find_tool(name):
    for d in ("/opt/homebrew/bin", "/usr/local/bin"):
        p = os.path.join(d, name)
        if os.path.exists(p):
            return p
    return shutil.which(name)


def run_plist(args, network=False):
    """Run a libimobiledevice command and parse its XML plist output."""
    cmd = list(args)
    if network:
        cmd.insert(1, "-n")
    try:
        out = subprocess.run(cmd, capture_output=True, timeout=30).stdout
    except (subprocess.TimeoutExpired, OSError):
        return None
    start = out.find(b"<?xml")
    if start < 0:
        return None
    end = out.rfind(b"</plist>")
    chunk = out[start:end + len(b"</plist>")] if end > start else out[start:]
    try:
        return plistlib.loads(chunk)
    except Exception:
        return None


def find_dict_with(obj, key):
    """Search nested plist data for the first dict that has `key`."""
    if isinstance(obj, dict):
        if key in obj:
            return obj
        for v in obj.values():
            hit = find_dict_with(v, key)
            if hit is not None:
                return hit
    elif isinstance(obj, list):
        for v in obj:
            hit = find_dict_with(v, key)
            if hit is not None:
                return hit
    return None


def collect():
    info_tool = find_tool("ideviceinfo")
    diag_tool = find_tool("idevicediagnostics")
    if not info_tool or not diag_tool:
        log("libimobiledevice is not installed. Run: brew install libimobiledevice")
        sys.exit(2)

    network = False
    info = run_plist([info_tool, "-x"])
    if not info:
        network = True
        info = run_plist([info_tool, "-x"], network=True)
    if not info:
        log("No trusted iPhone found over USB or Wi-Fi. Skipping.")
        return None

    product = info.get("ProductType", "")
    r = {
        "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": "mac",
        "model": MODEL_NAMES.get(product, product or None),
        "ios": info.get("ProductVersion"),
    }

    batt = run_plist([info_tool, "-x", "-q", "com.apple.mobile.battery"], network) or {}
    if "BatteryCurrentCapacity" in batt:
        r["battery_level"] = batt.get("BatteryCurrentCapacity")
    if "BatteryIsCharging" in batt:
        r["charging"] = bool(batt.get("BatteryIsCharging"))
    if "ExternalConnected" in batt:
        r["connected"] = bool(batt.get("ExternalConnected"))

    # Detailed battery data from the I/O registry.
    smart = None
    for entry in ("AppleSmartBattery", "AppleARMPMUCharger"):
        data = run_plist([diag_tool, "ioregentry", entry], network)
        smart = find_dict_with(data, "CycleCount") or find_dict_with(data, "DesignCapacity")
        if smart:
            break
    if smart:
        design = smart.get("DesignCapacity")
        max_cap = smart.get("NominalChargeCapacity") or smart.get("AppleRawMaxCapacity")
        if isinstance(design, int) and design > 0:
            r["design_mah"] = design
            if isinstance(max_cap, int) and max_cap > 0:
                r["max_mah"] = max_cap
                r["health_pct"] = round(min(max_cap / design * 100, 100), 1)
        if isinstance(smart.get("CycleCount"), int):
            r["cycle_count"] = smart["CycleCount"]
        temp = smart.get("Temperature")
        if isinstance(temp, int):
            r["temp_c"] = round(temp / 100, 1)
        if isinstance(smart.get("Voltage"), int):
            r["voltage_mv"] = smart["Voltage"]
        if "battery_level" not in r and isinstance(smart.get("CurrentCapacity"), int):
            r["battery_level"] = smart["CurrentCapacity"]
    else:
        log("Detailed battery data was not available from this iOS version.")

    disk = run_plist([info_tool, "-x", "-q", "com.apple.disk_usage"], network) or {}
    total = disk.get("TotalDiskCapacity") or disk.get("TotalDataCapacity")
    free = disk.get("TotalDataAvailable")
    if free is None:
        free = disk.get("AmountDataAvailable")
    if isinstance(total, int) and total > 0:
        r["storage_total_gb"] = round(total / 1e9, 2)
    if isinstance(free, int):
        r["storage_free_gb"] = round(free / 1e9, 2)

    return {k: v for k, v in r.items() if v is not None}


def changed_enough(r, last):
    if not last:
        return True
    if time.time() - last.get("_sent_at", 0) >= MIN_SEND_GAP_SEC:
        return True
    if r.get("charging") != last.get("charging") or r.get("connected") != last.get("connected"):
        return True
    if abs((r.get("battery_level") or 0) - (last.get("battery_level") or 0)) >= 5:
        return True
    if abs((r.get("storage_free_gb") or 0) - (last.get("storage_free_gb") or 0)) >= 0.5:
        return True
    if r.get("cycle_count") != last.get("cycle_count") or r.get("ios") != last.get("ios"):
        return True
    return False


def get_token():
    try:
        out = subprocess.run(
            ["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", "github", "-w"],
            capture_output=True, text=True, timeout=10)
        return out.stdout.strip() or None
    except OSError:
        return None


def send(r, repo, token):
    body = json.dumps({"event_type": "reading", "client_payload": {"reading": r}}).encode()
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/dispatches", data=body, method="POST",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json",
                 "User-Agent": "iphone-health-mac"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status == 204
    except urllib.error.HTTPError as e:
        log(f"GitHub returned {e.code}. Check that the token can write to {repo}.")
        return False
    except urllib.error.URLError as e:
        log(f"Network error: {e.reason}")
        return False


def main():
    r = collect()
    if r is None:
        return
    if "--print" in sys.argv:
        print(json.dumps(r, indent=2))
        return

    try:
        with open(CONFIG_FILE) as f:
            repo = json.load(f)["repo"]
    except (OSError, KeyError, ValueError):
        log(f"Missing {CONFIG_FILE}. Run install.sh first.")
        sys.exit(2)
    token = get_token()
    if not token:
        log("GitHub token not found in Keychain. Run install.sh again.")
        sys.exit(2)

    last = None
    try:
        with open(STATE_FILE) as f:
            last = json.load(f)
    except (OSError, ValueError):
        pass
    if "--force" not in sys.argv and not changed_enough(r, last):
        log("No meaningful change since last send. Skipping.")
        return

    if send(r, repo, token):
        os.makedirs(CONFIG_DIR, exist_ok=True)
        with open(STATE_FILE, "w") as f:
            json.dump({**r, "_sent_at": time.time()}, f)
        log(f"Sent: battery {r.get('battery_level')}%, health {r.get('health_pct')}%, "
            f"cycles {r.get('cycle_count')}, free {r.get('storage_free_gb')} GB")


if __name__ == "__main__":
    main()
