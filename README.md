# Glovebox Library

**Self-hosted dashcam viewer, timeline scrubber, telemetry HUD, and clip exporter** for footage backed up by [Glovebox](https://github.com/lubaxe/glovebox). Runs as a single Docker container next to your footage — no cloud, no account, and your source recordings stay strictly read-only.

## Features

- **Continuous drive playback (HLS virtual stitching):** Automatically joins one-minute recordings into complete drives (including minutes moved into `SavedClips`) and streams them seamlessly as a single continuous timeline via lossless on-demand HLS (fMP4) — native on Safari (macOS/iOS) and powered by bundled `hls.js` on Chrome, Edge, and Firefox, with zero disk duplication.
- **All 6 cameras in sync:** Watch any angle full-screen or all 6 cameras in a 3×2 grid with a docked timeline that never covers the video.
- **Instant timeline scrubbing:** Hover or drag across an entire drive using pre-generated half-second sprite sheets, with live clock and telemetry updates.
- **Recorded vehicle telemetry:** Displays speed (`MPH` or `km/h`), gear, rotating steering wheel angle, accelerator & brake pedals, turn signals, and driving assistance state (`Self Driving`, `Autosteer`, `Traffic-Aware Cruise`) read directly from the MP4 SEI metadata (firmware `2025.44.25+`, HW3/HW4).
- **Clip export with telemetry bar:** Mark **In / Out** points (up to 10 minutes, even across minute boundaries) and download either a single-camera MP4 or a 1920×808 6-camera 3×2 grid MP4 — with an optional **non-obstructive bottom telemetry bar** rendering live timestamp, speed, FSD status, steering wheel, gas, and brake cleanly underneath the cameras.
- **Keep & organize:** Add tags and notes to any recording, or copy important drives and Sentry events into a durable `KEEP_PATH` bundle with SHA-256 checksums that outlives normal retention pruning.
- **Read-only by design:** Your source footage folder is mounted `:ro`. Glovebox Library never modifies or deletes your originals.

---

## Quick Start (Docker Compose)

Requirements: Docker with Compose, and a folder containing your backed-up dashcam footage (`RecentClips`, `SavedClips`, `SentryClips`).

```bash
mkdir glovebox-library && cd glovebox-library
curl -fsSLO https://raw.githubusercontent.com/lubaxe/glovebox-archive/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/lubaxe/glovebox-archive/main/.env.example
```

Edit `.env` and set `FOOTAGE_PATH` to your footage directory, then start:

```bash
docker compose up -d
```

Open **`http://<your-server>:5500`** in any browser (Safari, Chrome, Edge, or Firefox).

### Updating

```bash
docker compose pull && docker compose up -d
```

Multi-arch images (`linux/amd64` and `linux/arm64`) are published to GHCR (`ghcr.io/lubaxe/glovebox-library`). Set `VERSION=1.0.0` in `.env` to pin a release instead of tracking `latest`.

> **Security note:** Glovebox Library has no built-in login. Run it on your local network only, and use a VPN (e.g., Tailscale/WireGuard) or an authenticating reverse proxy if you need remote access. Never expose port `5500` directly to the internet — recordings include GPS coordinates.

---

## Storage Setup Guides

Glovebox Library can read footage from local folders, direct network mounts (NFS / SMB), or pull from remote/cloud storage using the optional `importer` service.

### 1. Local Folder (Unraid, Synology, TrueNAS, Linux)

Set `FOOTAGE_PATH`, `PUID`, and `PGID` in `.env` so the container user has read permission on your footage:

| Platform | Typical `PUID` / `PGID` | Example `FOOTAGE_PATH` | Example `DATA_PATH` |
|---|---|---|---|
| **Unraid** | `99` / `100` | `/mnt/user/Dashcam` | `/mnt/user/appdata/glovebox-library/data` |
| **Synology DSM** | `1026` / `100` (check `id`) | `/volume1/dashcam` | `/volume1/docker/glovebox-library/data` |
| **TrueNAS SCALE** | `568` / `568` (or `id`) | `/mnt/pool/dashcam` | `/mnt/pool/apps/glovebox-library/data` |
| **Linux / Proxmox** | `1000` / `1000` (check `id`) | `/srv/dashcam` | `./data` |

*(Upgrading from an older setup? `TESLACAM_PATH` is still accepted as a fallback if `FOOTAGE_PATH` is unset.)*

### 2. Direct NFS Share

Mount an NFSv4 export directly into the container read-only (no local copy):

1. Download [`compose.nfs.yaml`](compose.nfs.yaml) next to `compose.yaml`.
2. Add to `.env`:
   ```env
   NFS_HOST=192.168.1.10
   NFS_EXPORT=/export/dashcam
   ```
3. Start with both Compose files:
   ```bash
   docker compose -f compose.yaml -f compose.nfs.yaml up -d
   ```

### 3. Direct SMB / CIFS Share

Mount a Windows, Unraid, Synology, or TrueNAS SMB share directly read-only (requires `cifs-utils` on the Docker host):

1. Download [`compose.smb.yaml`](compose.smb.yaml) next to `compose.yaml`.
2. Add to `.env`:
   ```env
   SMB_HOST=192.168.1.10
   SMB_SHARE=Dashcam
   SMB_USER=glovebox
   SMB_PASS=your-password
   ```
3. Start with both Compose files:
   ```bash
   docker compose -f compose.yaml -f compose.smb.yaml up -d
   ```

### 4. Cloud Storage & Remote NAS (S3, Backblaze B2, Cloudflare R2, Google Drive, OneDrive, Dropbox, SFTP, WebDAV)

Use the optional **`importer`** service (powered by [rclone](https://rclone.org/overview/)) to periodically pull new recordings into `IMPORT_PATH` every 15 minutes. The importer is **copy-only** — it never deletes files locally or on the remote.

1. Configure your rclone remote interactively (saved in `DATA_PATH/rclone/rclone.conf`):
   ```bash
   docker compose --profile remote run --rm --entrypoint rclone importer config --config /config/rclone/rclone.conf
   ```
   Follow the prompts for your provider (`s3`, `b2`, `drive`, `onedrive`, `dropbox`, `smb`, `sftp`, `webdav`, etc.).

2. Create `sources.json` next to `compose.yaml` (see [`sources.example.json`](sources.example.json)):
   ```json
   [
     {
       "name": "b2-car",
       "type": "rclone",
       "source": "b2:my-glovebox-bucket/footage"
     },
     {
       "name": "gdrive",
       "type": "rclone",
       "source": "gdrive:Glovebox"
     }
   ]
   ```
   - `name`: unique subfolder name created inside `IMPORT_PATH` (also shown as the source label in the UI).
   - `source`: rclone remote path holding `RecentClips`, `SavedClips`, and `SentryClips`.

3. Start both the library and the importer:
   ```bash
   docker compose --profile remote up -d
   docker compose logs -f importer
   ```

### 5. Rsync over SSH or Rsync Daemon

The `importer` service also supports `rsync` sources:

1. For **rsync over SSH**, place your SSH private key, `known_hosts` (verify host fingerprints first), and an SSH `config` in `DATA_PATH/ssh/`.
2. Add an entry to `sources.json`:
   ```json
   [
     {
       "name": "ssh-nas",
       "type": "rsync",
       "source": "glovebox@nas.example:/srv/dashcam/"
     },
     {
       "name": "rsync-daemon",
       "type": "rsync",
       "source": "rsync://nas.example/dashcam/"
     }
   ]
   ```
3. Start with `docker compose --profile remote up -d`.

---

## Configuration Reference

All settings live in `.env` (see [`.env.example`](.env.example)):

| Variable | Default | Description |
|---|---|---|
| `FOOTAGE_PATH` | *(required)* | Local dashcam footage folder, mounted read-only (`TESLACAM_PATH` also supported) |
| `PORT` | `5500` | Web UI port |
| `KEEP_PATH` | `./keep` | Durable storage for kept original recordings |
| `DATA_PATH` | `./data` | SQLite notes/tags, scrub sprites, telemetry cache, and HLS cache |
| `IMPORT_PATH` | `./imports` | Destination folder for the optional remote `importer` |
| `PUID` / `PGID` | `1000` / `1000` | Container user/group IDs (Unraid: `99` / `100`) |
| `TZ` | `UTC` | Timezone for logs and timestamps |
| `DRIVE_GAP_SECONDS` | `300` | Gap between consecutive minutes that starts a new drive |
| `HLS_CACHE_MAX_BYTES` | `2147483648` | Max LRU disk cache size (bytes) for lossless HLS fMP4 segments (default `2 GiB`) |
| `IMPORT_INTERVAL` | `900` | Remote importer sync interval in seconds (15 minutes) |
| `VERSION` | `latest` | Docker image tag |

---

## Viewer Shortcuts

| Key | Action |
|---|---|
| `Space` or `K` | Play / Pause |
| `←` / `→` or `J` / `L` | Skip back / forward 5 seconds |
| `,` / `.` | Step back / forward 1 frame (when paused) |
| `[` / `]` | Jump to previous / next minute |
| `1` – `6` | Switch camera (Front, Rear, Left/Right Repeaters, Left/Right Pillars) |
| `G` | Toggle 6-camera Grid view |
| `C` | Open / close Clip Export panel (In/Out download) |
| `H` | Toggle Telemetry HUD overlay |
| `I` | Open / close Clip Details & Telemetry drawer |
| `F` | Toggle fullscreen |
| `Esc` | Close open panel or exit viewer |

---

## Keep & Retention

Open any recording, add tags (e.g., `incident, insurance`) and notes, and click **Save notes** or **Keep original footage**:

- Saved and Sentry events retain every camera file plus their JSON and thumbnail sidecars.
- Drives retain every minute and camera in the drive.
- Files must be untouched for 2 minutes (`SETTLE_SECONDS=120`) so in-progress uploads are never copied half-finished.
- Copies are byte-for-byte verified with SHA-256 checksums in `manifest.json` and published atomically.
- **Kept footage never expires.** Delete bundles from `KEEP_PATH` manually (while the container is stopped) when you no longer need them, and include `KEEP_PATH` and `DATA_PATH` in your backups.

Encrypted recordings (`EncryptedClips`) are intentionally hidden and never decrypted. Caches inside `DATA_PATH` (`scrub/`, `telemetry/`, `hls/`, `previews/`) can be safely deleted while the container is stopped and will regenerate on demand.

---

## Build from Source & Tests

```bash
git clone https://github.com/lubaxe/glovebox-archive.git && cd glovebox-archive
cp .env.example .env   # set FOOTAGE_PATH
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

Run the full test suite:

```bash
pip install -r library/requirements.txt
(cd library && python -m unittest test_app -v)
(cd importer && python -m unittest test_import -v)
node --test library/static/player.test.mjs library/static/scrub.test.mjs
(cd library/recording && go test ./...)
```

Technical details on playback and telemetry: [`library/VIEWER.md`](library/VIEWER.md).

## License

GPL-3.0; see [LICENSE](LICENSE). The viewer is adapted from [Glovebox](https://github.com/lubaxe/glovebox); see [`library/NOTICE.md`](library/NOTICE.md) for full attribution and third-party notices. Glovebox Library is not affiliated with Tesla.
