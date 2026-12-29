# Dwellers Gold Worldwide - Church Attendance Management

## Upgrading your live system (your data is kept)

Do this on a day with no service. You need Node.js 22.9 or newer on your computer.

1. Unzip the project and run `npm install`.
2. Copy `.env.example` to `.env` and fill in the **same database details your live site uses**.
   First change the database password in TiDB Cloud (the old code had a password written in it).
3. Run `npm run migrate`. It writes a backup into `backups/`, then upgrades the database.
   If the backup fails, nothing is changed. Keep the backup file somewhere private.
4. On Render, set the environment variables: `DB_*`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`
   (and your SMTP ones as before). Make sure the Node version is 22.9+.
   Build command `npm install`, start command `npm start`.
5. Deploy the new code. Sign in at `/login.html`, then remove `ADMIN_PASSWORD` from Render.

Deploy straight after step 3. The old code cannot handle some new data correctly, so do not leave it running.
The old PINs no longer exist.

**Rolling back:** create a new empty database, set `DB_NAME` to it and run
`npm run restore -- backups/<file>.json`, then point the old code at that database.

## Fresh install (no existing data)
Create an empty database (`setup.sql`), fill in `.env`, then `npm install` and `npm start`.

## After upgrading, check these
- **Settings > User accounts:** create accounts for leaders (choose which leader each one is) and ushers (role "Attendance officer").
- **Services:** Sunday Feast and Thursday In His Presence repeat weekly. Add others (ReGo Podcast, prayer, conferences).
  Old dates appear as "... Service (before upgrade)" and are treated as expected of everyone.
  Edit any that were optional to **Optional**, or people will be shown as absent from them.
- **All Members:** archive test or duplicate records; assign missing leaders.
- **Settings > Public sign-up:** untick to make every new self sign-up a visitor.

## The rules the system applies
- **Automatic conversion:** 4 different, non-cancelled services. Duplicates and removed records do not count.
  Visitors who already had 4 at the time of upgrade are converted by the upgrade.
- Removing attendance or cancelling a service later does **not** turn a member back into a visitor.
- **Absence:** only services that were held (at least one check-in), that the person is expected at,
  on or after the day they joined. 2 and 4 in a row are flagged.
  **Declining:** at least 2 fewer of the last 4 than the 4 before.
- **Roles:** enforced by the server. Officers can search people and check them in but cannot open reports or profiles.
- Passwords are hashed; sign-ins last 12 hours. Times are Ghana time (GMT).

## Everyday use
- **Check-in:** people scan the door QR and enter their phone, or an usher uses "Check someone in" / "Scan QR".
  The camera needs the https address (Render provides it).
- **ID cards:** All Members > Print ID cards (or a person's profile).
- **Backups:** `npm run backup`, or Settings > Download full backup. Do this regularly.
- **Forgot the admin password:** set `ADMIN_USERNAME` and `ADMIN_PASSWORD` in `.env`, run `npm run create-admin`.

## Testing
`npm test` with `DB_HOST/DB_USER/DB_PASSWORD` pointing at a **local test** MySQL server
(it creates and drops its own temporary database). Never point it at the live server.

## Days with no scheduled service
Check-in (public page and ushers) works only when a service exists for that day. Weekly services appear
automatically; for anything else an administrator adds it under **Services** first.

## Architecture: before and after
**Before:** Express 5 with MySQL/TiDB, one `server.js`, plain HTML pages. Attendance was keyed by phone and date
(one check-in per day), admin pages were guarded by PINs visible in the page source, the database password was
written in `db.js`, names were shown unescaped, and members could be deleted outright.

**Now:** the same stack and look.
- `server.js`: routes and permission checks
- `lib/`: sign-in (`auth`), check-in and conversion (`people`), absence and analytics (`insights`),
  reports (`reports`), database upgrade (`schema`), backup (`backup`)
- `public/`: the pages, with shared `common.css` and `common.js`
- Attendance is keyed by person and service. Members are archived instead of deleted.

## Not yet verified
Tested on MariaDB 10.11, not on TiDB Cloud or Render. Not tested with a real phone camera or a real email account.
