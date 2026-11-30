# iPhone Health Dashboard

A private, self-updating dashboard for iPhone battery and storage.

- **Dashboard:** https://michaeluretzky.github.io/iphone-health-dashboard/
- **Data:** `data/readings.enc`, encrypted with AES-256-GCM. Only your passphrase can open it. The code in this repo is public; your readings are not readable.

## How it works

```
iPhone Shortcut ─┐                       GitHub Action                     Dashboard (GitHub Pages)
 (battery, charge)├─► repository_dispatch ─► decrypt → add → encrypt ─► data/readings.enc ─► decrypt in browser
Mac collector ───┘                         (passphrase = repo secret)
 (health, cycles, temp, storage)
```

| Source | What it sends | When |
| --- | --- | --- |
| iPhone Shortcut | Battery %, charging, plugged in, brightness, iOS version | When you plug in or unplug, and at set times |
| Mac collector | Battery %, health %, cycle count, design vs. full capacity, temperature, voltage, storage used/free, model, iOS | Every 30 min while the iPhone is reachable (sends when something changed, or every 2 hours) |
| Manual log (optional Shortcut) | Maximum Capacity % and cycle count from Settings | Whenever you run it |

The dashboard shows: battery now, battery health with trend and projected date to 80%, charge cycles, storage used with a projected full date, average drain per hour, estimated hours per full charge, daily charge count, battery temperature, alerts and recent readings. Date range: 24H, 7D, 30D, 90D, All. It refreshes every 5 minutes.

---

## Setup (about 15 minutes)

### Step 1 — Set your dashboard passphrase

1. Open **[Settings → Secrets and variables → Actions](https://github.com/michaeluretzky/iphone-health-dashboard/settings/secrets/actions)**.
2. Click **New repository secret**.
3. Name: `DASHBOARD_PASSPHRASE`. Value: a long passphrase you will remember (at least 12 characters).
4. Save it in your password manager too. **If you lose it, the stored readings cannot be recovered.**

### Step 2 — Create a GitHub token for sending readings

1. Open **[Fine-grained tokens → Generate new token](https://github.com/settings/personal-access-tokens/new)**.
2. Name: `iphone-health`. Expiration: the longest option you are comfortable with (set a calendar reminder to renew).
3. **Repository access:** Only select repositories → `iphone-health-dashboard`.
4. **Permissions → Repository permissions → Contents:** Read and write. Leave everything else as is.
5. Generate and copy the token (starts with `github_pat_`). You will paste it in the Shortcut and the Mac installer.

This token can only change this one repo. It cannot read your other repos.

### Step 3 — Build the iPhone Shortcut

In the **Shortcuts** app, tap **+** to make a new shortcut. Name it **Log iPhone Battery**. Add these actions in order:

| # | Action | Setting |
| --- | --- | --- |
| 1 | **Get Battery Status** | leave on **Battery Level** |
| 2 | **Set Variable** | name `level`, input: *Battery Status* from step 1 |
| 3 | **Get Battery Status** | tap *Battery Level* → change to **Is Charging** |
| 4 | **Set Variable** | name `charging` |
| 5 | **Get Battery Status** | change to **Is Connected to Charger** |
| 6 | **Set Variable** | name `connected` |
| 7 | **Get Device Details** | **System Version** |
| 8 | **Set Variable** | name `ios` |
| 9 | **Get Device Details** | **Current Brightness** |
| 10 | **Set Variable** | name `brightness` |
| 11 | **Current Date** | — |
| 12 | **Format Date** | Date Format: **ISO 8601**, Include Time: **on** |
| 13 | **Get Contents of URL** | see below |

Step 13 — **Get Contents of URL**:

- URL: `https://api.github.com/repos/michaeluretzky/iphone-health-dashboard/dispatches`
- Tap **Show More**. Method: **POST**
- **Headers** (add 3):
  - `Authorization` → `Bearer github_pat_...your token...`
  - `Accept` → `application/vnd.github+json`
  - `X-GitHub-Api-Version` → `2022-11-28`
- **Request Body:** **JSON**. Add 2 fields:
  - `event_type` (Text) → `reading`
  - `client_payload` (Dictionary) → inside it add:

| Key | Type | Value |
| --- | --- | --- |
| `source` | Text | `phone` |
| `ts` | Text | *Formatted Date* (step 12) |
| `battery_level` | Text | variable `level` |
| `charging` | Text | variable `charging` |
| `connected` | Text | variable `connected` |
| `ios` | Text | variable `ios` |
| `brightness` | Text | variable `brightness` |
| `model` | Text | `iPhone` |

Tap the ▶ button to test. No output means success (GitHub replies with an empty 204). The reading shows on the dashboard in 1–3 minutes.

> Text type is fine for numbers and Yes/No values. The GitHub Action converts them.

### Step 4 — Make it run automatically

In Shortcuts → **Automation** → **+**, create these personal automations. For each one choose **Run Immediately**, turn **Notify When Run** off, and set the action to **Run Shortcut → Log iPhone Battery**.

1. **Charger** → **Is Connected** and **Is Disconnected** (tracks every charge session)
2. **Time of Day** → 8:00 AM, daily. Repeat for 12:00 PM, 4:00 PM, 8:00 PM and 11:30 PM (tracks drain during the day)
3. Optional: **Battery Level** → **Falls Below 20%** (catches heavy-drain days)

More time-of-day automations give a more accurate drain rate.

### Step 5 — Install the Mac collector

The Mac reads the detailed numbers iOS does not give to Shortcuts: battery health, cycle count, temperature and storage.

1. Connect your iPhone to the Mac with a cable once. Unlock it and tap **Trust**.
2. Optional, for Wi-Fi reads: in **Finder**, select the iPhone and turn on **Show this iPhone when on Wi-Fi**.
3. In Terminal:

```bash
git clone https://github.com/michaeluretzky/iphone-health-dashboard.git
cd iphone-health-dashboard/mac
bash install.sh
```

The installer adds `libimobiledevice` with Homebrew (if needed), saves your token in the macOS Keychain, and schedules the collector every 30 minutes with launchd. It prints one test reading at the end.

Useful commands:

```bash
python3 ~/.iphone-health/iphone_health.py --print   # read only, do not send
python3 ~/.iphone-health/iphone_health.py --force   # send a reading now
tail -f ~/.iphone-health/collector.log              # see what it did
RESET_TOKEN=1 bash install.sh                       # replace the token
bash uninstall.sh                                   # remove everything
```

### Step 6 — Open the dashboard

Open https://michaeluretzky.github.io/iphone-health-dashboard/ on your iPhone, enter the passphrase and tick **Remember on this device**. Then tap **Share → Add to Home Screen**.

---

## Optional: log battery health from Settings

If your Mac is not always nearby, you can log health by hand. Make a second shortcut, **Log Battery Health**:

1. **Ask for Input** → Number, prompt "Maximum Capacity %" (from Settings → Battery → Battery Health)
2. **Set Variable** `health`
3. **Ask for Input** → Number, prompt "Cycle Count" (Settings → General → About, on newer iPhones)
4. **Set Variable** `cycles`
5. **Get Contents of URL** — same as step 13 above, but `client_payload` has `source` = `manual`, `health_pct` = `health`, `cycle_count` = `cycles`.

## Alerts

| Alert | Rule |
| --- | --- |
| Battery health under 85% / below 80% | Latest health reading |
| Storage over 85% / almost full | Used space ≥ 85% / ≥ 95% |
| High battery temperature | Any reading ≥ 35°C in range (red at 40°C) |
| Fast battery drain | Average ≥ 8% per hour unplugged |
| Shortcut / Mac collector quiet | No phone reading in 24 hours / no Mac reading in 7 days |

## Privacy notes

- Readings are encrypted before they are saved. The key comes from your passphrase (PBKDF2-SHA256, 250,000 rounds). Decryption happens only in your browser.
- The repo is public so GitHub Pages is free. Anyone can see the code and **when** readings arrive (commit times), but not the readings themselves.
- The Shortcut and the Mac keep the token on your devices only. It is never in this repo.

## Limits

- iOS does not let Shortcuts read battery health, cycle count, temperature or storage. Those come from the Mac or the manual log.
- Screen Time and per-app battery use cannot be exported.
- Health % from the Mac is full-charge capacity ÷ design capacity. It can differ from Settings by 1–2 points.
- GitHub may delay Actions by a minute or two at busy times.
