# EXIF Timeline

A small web app for fixing the timestamps and timezones of Immich photos — especially albums where some photos were uploaded with the wrong timezone.

Photos are ordered by their **true capture instant** (so a mis-tagged timezone never reorders them) and displayed in each photo's **own local time + IANA zone**.

https://github.com/user-attachments/assets/2b0acd16-a55b-4026-93c9-0c480d443777

## Features

- **Timezone warnings (GPS-first).** A `!` badge flags photos whose timestamp looks wrong:
  - **Timezone** — if the photo has GPS, its location's zone is the source of truth; a mismatching offset is flagged with a one-click re-tag that keeps the absolute instant.
  - **Time-of-day** — independently, the filename's clock is reconciled against the stored time (handling both local-clock and UTC filenames, e.g. Pixel `PXL_…`); a drift over 60s is flagged even when the zone is correct.
- **Fix picker.** Click a badge for a highlighted suggestion, the timezones already present in the album, or any IANA zone via "Other…". Picks relabel while keeping the capture instant; the time fix sets the clock from the filename.
- **Bulk timezone editor.** Select photos → *Change Timezone* → pick an IANA zone (DST-aware). Defaults to keeping the absolute time; override the per-photo shift (e.g. `0` to relabel only).
- **Mark as correct.** Suppress a false warning per-photo, in bulk, or from the fix picker. Stored in the asset's Immich description (`[tz-ok]`), so it syncs across devices.
- **Select by timezone.** *Select ▾* selects every photo with a given timezone.
- **Reorder slider.** Select photos and drop them between others to set timestamps by interpolation.

## Setup

1. Set `IMMICH_URL` in `.env` (Immich 4 or later)
2. `npm install && npm run dev`
3. Open the app, paste your Immich API key (needs `asset.read`, `asset.view`, `asset.update`, `album.read` scopes)
