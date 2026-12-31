# Kumon Winter Garden — Center Attendance (v1)

Local-first check-in for Kumon Winter Garden. One browser app, one always-on server on the center desktop, and a SQLite database on that machine’s disk. Class-day attendance keeps working on the center LAN when the internet is down.

Times are stored in UTC and shown in `America/New_York`.

## What v1 does

- Staff **Today** view: search active students, live present list, same-name disambiguation, check in, check out, missed desk entry (arrival time unknown), prior-day unresolved visits shown separately as presence unverified, and closing review.
- Parents use a center-issued family PIN or private link. They only see and check in/out their own children. Parent writes use `source = parent`. Staff can override.
- Owner/supervisor: roster add/edit/archive, K-SIS CSV preview/import with column mapping, family PIN/link rotation, history, CSV export, print view, and corrections.
- Named accounts: `staff` (Today + check-in/out), `supervisor` and `owner` (roster, import, families, history, corrections, backup status).
- One open visit per student, idempotent writes, optimistic concurrency, and atomic SQLite transactions that write the visit and an append-only `visit_events` row together.
- Live sync over Server-Sent Events, with a stale-view indicator, last-updated time, and a failed-write banner if the host is unreachable.
- Daily encrypted SQLite backup to a separate path, plus a restore script verified onto a fresh database.

v1 uses simple check-out. There is no Ready-for-pickup queue.

## Requirements

- Node.js 22 or newer
- A desktop that stays on during class
- Optional: OpenSSL for LAN HTTPS certificates

## First start on the center desktop

```bash
cd /path/to/Check-in-app
npm install
npm start
```

The server listens on `http://0.0.0.0:8787` by default.

On first boot it creates `data/attendance.db` and seeds demo accounts:

| Role | Username | Password |
| --- | --- | --- |
| Owner | `owner` | `KumonOwner1!` |
| Supervisor | `supervisor` | `KumonSuper1!` |
| Staff | `staff` | `KumonStaff1!` |

Family PINs are printed once in the server log. Rotate them in **Family PINs** before live use, and change the staff passwords by creating named accounts.

Open `http://127.0.0.1:8787` on the desk computer.

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` | Database, backup key |
| `DB_PATH` | `$DATA_DIR/attendance.db` | SQLite file |
| `BACKUP_DIR` | `./backups` | Encrypted backup folder — point this at a separate disk or USB path |
| `BACKUP_ENCRYPTION_KEY` | auto-generated `data/backup.key` | 64 hex characters, or a passphrase |
| `TLS_CERT` / `TLS_KEY` | unset | Enable HTTPS |

Keep `data/backup.key` (or `BACKUP_ENCRYPTION_KEY`) off the backup disk. A backup without the key cannot be restored.

## LAN HTTPS

Staff tablets and the desk browser should use HTTPS on the center network.

```bash
npm run certs
TLS_CERT=certs/lan-cert.pem TLS_KEY=certs/lan-key.pem npm start
```

`npm run certs` writes a self-signed certificate for localhost and the machine’s current LAN IP. Trust that certificate on staff devices, or replace it with a certificate issued for the center’s local hostname.

Give the host a stable LAN address (DHCP reservation). Staff devices open `https://<center-desktop-lan-ip>:8787`.

The app does not need the public internet for check-in, Today, history, or backup. If the internet is down and the LAN and host are up, attendance continues.

## Cloudflare Tunnel for parent phones

Parents can reach only the family check-in view, and only when the center has internet. The database stays on the center desktop.

1. Install [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) on the center desktop.
2. Create a tunnel and point it at the local server:

```bash
cloudflared tunnel login
cloudflared tunnel create kumon-winter-garden
cloudflared tunnel route dns kumon-winter-garden attendance.example.com
```

3. Run the tunnel toward the local HTTPS or HTTP port:

```bash
cloudflared tunnel run --url http://127.0.0.1:8787 kumon-winter-garden
```

4. In **Family PINs**, rotate a private link and send the parent `https://attendance.example.com/parent.html?link=<token>` or the family PIN page at `https://attendance.example.com/parent.html`.

If the tunnel or internet is down, parents cannot check in remotely. Staff on the LAN continue as usual. After service returns, reconcile any paper-sheet times with **Paper fallback / manual entry**.

Do not expose the staff app without HTTPS. Parent sessions are family-scoped: a parent API call for another family’s student is rejected.

## Daily operation

1. Staff sign in and open **Today**.
2. Search the student. If two active students share a name, use the K-SIS ID or short stable ID shown under the name.
3. **Check in** on arrival. The student appears on the live list only after the save succeeds.
4. **Check out** when the student leaves. The same student can return later the same day as a new visit.
5. If staff see a student who was never checked in, use **Missed desk**. Arrival stays blank and labeled unknown.
6. At closing, review open visits. Prior-day unresolved visits stay listed as **presence unverified**. A date change never closes a visit. Resolve the old visit before that student starts a new one.

### Host, Wi-Fi, or power outage

1. Use the staff paper sheet for arrivals and departures.
2. The Today view shows a stale indicator and last-updated time if the screen loses the server. A failed save shows a banner.
3. When the server is back, enter the paper times as manual events and confirm the live list matches the room.

## Backup and restore

The running server writes an encrypted backup at least daily while the host is available. Owners and supervisors can see the last success and any failure on **Backup**. Owners can run a backup immediately.

Manual backup:

```bash
BACKUP_DIR=/mnt/usb/kumon-backups npm run backup
```

Restore onto a **fresh** database file (the script refuses to overwrite):

```bash
npm run restore -- --backup /mnt/usb/kumon-backups/attendance-....db.enc --out /tmp/restored-attendance.db
```

The restore command decrypts the file, opens the new database, and prints roster, visit, and event counts. To run the app from a restored file:

```bash
DB_PATH=/tmp/restored-attendance.db npm start
```

Copy `data/backup.key` with the same care as the database. Test restore on a separate machine before live use.

## Tests

```bash
npm install
npm test
npm run build
```

Behavior tests cover the six pilot checks from the product spec, plus parent family isolation and staff override of a parent check-in.

## Project layout

- `src/domain/types.ts` — data shapes
- `src/domain/attendance.ts` — visit rules, state transitions, idempotency, concurrency, prior-day unresolved rules, correction validation
- `src/server/` — HTTP API, SQLite store, auth, SSE, encrypted backup
- `public/` — staff and parent browser UI
- `scripts/restore.ts` — verified restore onto a fresh database

Staff lookup, parent check-in, and a future QR kiosk should call the same attendance module.
