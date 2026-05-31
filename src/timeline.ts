import { ImmichApi } from './immich-api';
import type { Asset } from './immich-api';
import { showSliderModal } from './slider';
// @ts-expect-error: tz-lookup has no types
import tzlookup from 'tz-lookup';

let api: ImmichApi;
let assets: Asset[] = [];
let selected: Set<number> = new Set();
let lastClickedIndex: number | null = null;
let activeTimezones: string[] = [];
let lastQuickfixTz: string | null = null;

function getLocalTzOffset(): string {
  const localOffset = -new Date().getTimezoneOffset();
  const sign = localOffset >= 0 ? '+' : '-';
  const absMin = Math.abs(localOffset);
  return `${sign}${String(Math.floor(absMin / 60)).padStart(2, '0')}:${String(absMin % 60).padStart(2, '0')}`;
}

/** The browser's current IANA timezone, e.g. "Europe/Tallinn". */
function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** All IANA zone names for the picker, with a small fallback for old engines. */
function listIanaZones(): string[] {
  const sv = (Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
  if (typeof sv === 'function') {
    try { return sv('timeZone'); } catch { /* fall through */ }
  }
  return [
    'UTC', 'Europe/London', 'Europe/Berlin', 'Europe/Helsinki', 'Europe/Tallinn',
    'Europe/Moscow', 'America/New_York', 'America/Chicago', 'America/Denver',
    'America/Los_Angeles', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Shanghai',
    'Asia/Tokyo', 'Australia/Sydney',
  ];
}

function getAllOffsets(): string[] {
  const offsets: string[] = [];
  for (let h = -12; h <= 14; h++) {
    for (const m of [0, 30]) {
      if (h === -12 && m === 30) continue;
      if (h === 14 && m === 30) continue;
      const absH = Math.abs(h);
      offsets.push(`${h < 0 ? '-' : '+'}${String(absH).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    }
  }
  return [...new Set(offsets)];
}

function saveTzPreference() {
  localStorage.setItem('filename-tzs', JSON.stringify(activeTimezones));
}

// ---------------------------------------------------------------------------
// Local-time helpers.
//
// Immich models a photo's time as a wall-clock time plus a UTC offset (the
// `dateTimeOriginal` string carries both, e.g. "2024-01-15T17:00:00+09:00").
// We DISPLAY the embedded wall-clock (so timezone edits are visible), but SORT
// by the absolute UTC instant — the instant is reliable even when a photo's
// timezone label is wrong, keeping true chronological order.
// ---------------------------------------------------------------------------

/** Parse the offset (in minutes) embedded at the end of an ISO datetime string.
 *  "Z" or no offset → 0. Accepts plain offset strings too ("+09:00"). */
export function offsetMinOf(iso: string): number {
  const m = iso.trim().match(/([+-])(\d{2}):?(\d{2})$/);
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]);
}

/** Extract the wall-clock Y/M/D H:M:S from an ISO string (offset ignored). */
function localPartsOf(iso: string): [number, number, number, number, number, number] | null {
  const m = iso.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return [+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]];
}

/** Wall-clock instant as a comparable number (the local time treated as if UTC).
 *  Used for time arithmetic on the displayed local time (shift math, slider). */
export function localMs(iso: string): number {
  const p = localPartsOf(iso);
  if (!p) return NaN;
  return Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4], p[5]);
}

/** Format minutes as an offset string, e.g. 540 → "+09:00". */
function minutesToOffset(min: number): string {
  const sign = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** Human label for a photo's offset, e.g. "UTC+09:00". */
export function offsetLabelOf(iso: string): string {
  return `UTC${minutesToOffset(offsetMinOf(iso))}`;
}

/** The offset string of a photo, e.g. "+09:00" (normalising "Z" → "+00:00"). */
export function offsetOf(iso: string): string {
  return minutesToOffset(offsetMinOf(iso));
}

/** True for IANA zone names like "Europe/Berlin", "America/New_York". */
function isIanaName(tz: string): boolean {
  return /^[A-Za-z]+\/[A-Za-z0-9_+\-/]+$/.test(tz);
}

/** Display label for an asset's timezone: Immich's IANA name if it has one,
 *  else an IANA name inferred from the album's GPS photos (see inferZone),
 *  else the numeric UTC offset embedded in dateTimeOriginal. */
function tzLabelOf(asset: Asset): string {
  const tz = asset.exifInfo?.timeZone;
  if (tz && isIanaName(tz)) return tz;
  const inferred = inferZone(asset);
  if (inferred) return inferred;
  const dt = asset.exifInfo?.dateTimeOriginal;
  return dt ? offsetLabelOf(dt) : '';
}

type AssetWithDebug = Asset & {
  _debugRaw?: { localDateTime: string | null; dateTimeOriginal: string | null; timeZone: string | null };
};

/** A JSON dump of one asset: raw Immich fields (pre-normalization) plus the
 *  values this app derives from them. For copy-to-clipboard debugging. */
function buildDebugInfo(asset: Asset): string {
  const raw = (asset as AssetWithDebug)._debugRaw;
  const dt = asset.exifInfo?.dateTimeOriginal ?? null;
  const utcMs = dt ? Date.parse(dt) : NaN;
  return JSON.stringify({
    id: asset.id,
    originalFileName: asset.originalFileName,
    immichRaw: raw ?? {
      localDateTime: asset.localDateTime,
      dateTimeOriginal: dt,
      timeZone: asset.exifInfo?.timeZone ?? null,
    },
    device: { make: asset.exifInfo?.make ?? null, model: asset.exifInfo?.model ?? null },
    coords: { latitude: asset.exifInfo?.latitude ?? null, longitude: asset.exifInfo?.longitude ?? null },
    normalized: {
      dateTimeOriginal: dt,
      offset: dt ? offsetOf(dt) : null,
      localWallClock: dt ? formatDateTime(dt) : null,
      sortKeyLocalMs: dt ? localMs(dt) : null,
      utcInstant: isNaN(utcMs) ? null : new Date(utcMs).toISOString(),
    },
    label: { tzLabel: tzLabelOf(asset), inferredZone: inferZone(asset) },
    description: asset.exifInfo?.description ?? null,
    markedCorrect: isMarkedCorrect(asset),
    albumZones,
  }, null, 2);
}

/** Copy text to the clipboard, with a fallback for non-secure contexts. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

let cardMenuEl: HTMLElement | null = null;

function closeCardMenu() {
  if (!cardMenuEl) return;
  cardMenuEl.remove();
  cardMenuEl = null;
  document.removeEventListener('click', onDocClickCloseCardMenu, true);
}

function onDocClickCloseCardMenu(e: MouseEvent) {
  if (cardMenuEl && !cardMenuEl.contains(e.target as Node)) closeCardMenu();
}

/** Per-card "⋮" menu: mark-as-correct toggle + copy debug info. */
function showCardMenu(anchor: HTMLElement, asset: Asset) {
  const reopening = cardMenuEl?.dataset.assetId === asset.id;
  closeCardMenu();
  if (reopening) return; // clicking ⋮ again closes it

  const menu = document.createElement('div');
  menu.className = 'card-menu';
  menu.dataset.assetId = asset.id;

  const markItem = document.createElement('button');
  markItem.className = 'card-menu-item';
  markItem.textContent = isMarkedCorrect(asset) ? 'Unmark timezone' : 'Mark timezone correct';
  markItem.addEventListener('click', async (e) => {
    e.stopPropagation();
    markItem.textContent = 'Saving...';
    const ok = await setMarkedCorrect(asset, !isMarkedCorrect(asset));
    closeCardMenu();
    if (ok) renderGrid();
  });
  menu.appendChild(markItem);

  const copyItem = document.createElement('button');
  copyItem.className = 'card-menu-item';
  copyItem.textContent = 'Copy debug info';
  copyItem.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ok = await copyText(buildDebugInfo(asset));
    copyItem.textContent = ok ? 'Copied!' : 'Copy failed';
    setTimeout(closeCardMenu, 700);
  });
  menu.appendChild(copyItem);

  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${r.bottom + window.scrollY + 4}px`;
  menu.style.left = `${r.left + window.scrollX}px`;

  cardMenuEl = menu;
  // Capture-phase listener so the next click anywhere closes the menu.
  setTimeout(() => document.addEventListener('click', onDocClickCloseCardMenu, true), 0);
}

/** IANA zones the user actually visited (from GPS photos), most-frequent first.
 *  Stable across edits — GPS coordinates never change — so computed once on load. */
let albumZones: string[] = [];

function computeAlbumZones() {
  const counts = new Map<string, number>();
  for (const a of assets) {
    const lat = a.exifInfo?.latitude;
    const lon = a.exifInfo?.longitude;
    if (lat == null || lon == null) continue;
    const name = getTzNameFromCoords(lat, lon);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  albumZones = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
}

/** Infer an IANA zone whose offset matches the photo's CURRENT offset, keeping
 *  the label consistent with the displayed time:
 *   - GPS photo → its location's zone, but only if that zone's offset matches.
 *   - No GPS → the first visited zone (albumZones) whose offset matches.
 *   - No consistent match → null (caller falls back to the raw offset). */
function inferZone(asset: Asset): string | null {
  const dt = asset.exifInfo?.dateTimeOriginal;
  if (!dt) return null;
  const offMin = offsetMinOf(dt);
  const at = new Date(Date.parse(dt));
  if (isNaN(at.getTime())) return null;

  const matches = (zone: string) => {
    const off = getOffsetForTzAt(zone, at);
    return off != null && offsetMinOf(off) === offMin;
  };

  const lat = asset.exifInfo?.latitude;
  const lon = asset.exifInfo?.longitude;
  if (lat != null && lon != null) {
    const gps = getTzNameFromCoords(lat, lon);
    return gps && matches(gps) ? gps : null;
  }

  for (const zone of albumZones) {
    if (matches(zone)) return zone;
  }
  return null;
}

/** Build an offset-bearing ISO string from a wall-clock instant + offset.
 *  `ms` is a localMs value (wall-clock treated as UTC). */
export function localMsToIso(ms: number, offset: string): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const off = offset === 'Z' ? '+00:00' : offset;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${off}`;
}

/** Build an offset-bearing ISO string from raw wall-clock parts + offset. */
function partsToIso(parts: [number, number, number, number, number, number], offset: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const off = offset === 'Z' ? '+00:00' : offset;
  return `${parts[0]}-${pad(parts[1])}-${pad(parts[2])}T${pad(parts[3])}:${pad(parts[4])}:${pad(parts[5])}${off}`;
}

/** Sort comparator: newest first by true UTC capture instant, undated last.
 *  Uses the absolute instant (not the wall-clock) so photos stay in real
 *  chronological order even when a timezone label is wrong — the instant
 *  embedded in dateTimeOriginal is reliable; only the displayed local time
 *  is affected by a bad zone. */
function compareByInstant(a: Asset, b: Asset): number {
  const da = a.exifInfo?.dateTimeOriginal;
  const db = b.exifInfo?.dateTimeOriginal;
  if (!da && !db) return 0;
  if (!da) return 1;
  if (!db) return -1;
  return Date.parse(db) - Date.parse(da);
}

/** Resolve a timeZone string ("Europe/Berlin", "UTC+2", "+02:00") to offset minutes. */
function offsetMinFromTimeZone(tz: string, at: Date): number | null {
  // Explicit numeric offset, optionally prefixed with UTC/GMT.
  const m = tz.trim().match(/^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  if (m) return (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +(m[3] || 0));
  // IANA name — resolve via Intl (handles DST at the given instant).
  const off = getOffsetForTzAt(tz, at);
  return off ? offsetMinOf(off) : null;
}

/** Immich serializes `dateTimeOriginal` as a UTC instant and keeps the real
 *  zone separately (asset.localDateTime wall-clock, exifInfo.timeZone). Fold the
 *  offset back into dateTimeOriginal so the rest of the app can treat it as a
 *  single offset-bearing local time. Idempotent. */
function normalizeAssetTime(asset: Asset) {
  const dt = asset.exifInfo?.dateTimeOriginal;
  if (!dt) return;

  const utcMs = Date.parse(dt);
  if (isNaN(utcMs)) return;

  // Prefer the precomputed local wall-clock; the offset is just local − UTC.
  const local = asset.localDateTime;
  if (local && localPartsOf(local)) {
    const offsetMin = Math.round((localMs(local) - utcMs) / 60_000);
    asset.exifInfo!.dateTimeOriginal = partsToIso(localPartsOf(local)!, minutesToOffset(offsetMin));
    return;
  }

  // Fall back to the timeZone string.
  if (asset.exifInfo?.timeZone) {
    const offsetMin = offsetMinFromTimeZone(asset.exifInfo.timeZone, new Date(utcMs));
    if (offsetMin != null && !isNaN(offsetMin)) {
      asset.exifInfo.dateTimeOriginal = localMsToIso(utcMs + offsetMin * 60_000, minutesToOffset(offsetMin));
    }
  }
  // Otherwise leave it as UTC — we have nothing better to go on.
}

/** Resolve GPS coords to IANA timezone name (e.g. "America/New_York"). */
function getTzNameFromCoords(lat: number, lon: number): string | null {
  try {
    return tzlookup(lat, lon) as string;
  } catch {
    return null;
  }
}

const offsetCache = new Map<string, string | null>();

/** Compute the UTC offset string ("+HH:MM") for an IANA timezone at a given moment.
 *  Accounts for DST since the offset varies across the year. Memoized per
 *  (zone, year-month) since the offset only changes at DST boundaries. */
function getOffsetForTzAt(tzName: string, atDate: Date): string | null {
  const key = `${tzName}|${atDate.getUTCFullYear()}-${atDate.getUTCMonth()}`;
  const cached = offsetCache.get(key);
  if (cached !== undefined) return cached;
  const result = computeOffsetForTzAt(tzName, atDate);
  offsetCache.set(key, result);
  return result;
}

function computeOffsetForTzAt(tzName: string, atDate: Date): string | null {
  try {
    const fmt = new Intl.DateTimeFormat('en', { timeZone: tzName, timeZoneName: 'longOffset' });
    const part = fmt.formatToParts(atDate).find(p => p.type === 'timeZoneName');
    if (!part) return null;
    // part.value is "GMT+02:00", "GMT-05:00", or "GMT" for UTC
    if (part.value === 'GMT') return '+00:00';
    const match = part.value.match(/GMT([+-])(\d{1,2}):?(\d{2})?/);
    if (!match) return null;
    const sign = match[1];
    const hh = match[2].padStart(2, '0');
    const mm = (match[3] ?? '00').padStart(2, '0');
    return `${sign}${hh}:${mm}`;
  } catch {
    return null;
  }
}

/** Get the GPS-derived timezone offset for an asset at its filename's parsed time. */
function getGpsTimezoneForAsset(asset: Asset, atDate: Date): { name: string; offset: string } | null {
  const lat = asset.exifInfo?.latitude;
  const lon = asset.exifInfo?.longitude;
  if (lat == null || lon == null) return null;

  const name = getTzNameFromCoords(lat, lon);
  if (!name) return null;

  const offset = getOffsetForTzAt(name, atDate);
  if (!offset) return null;

  return { name, offset };
}

function makeDateWithOffset(year: number, month: number, day: number, hour: number, min: number, sec: number, offset: string): Date {
  const pad = (n: number) => String(n).padStart(2, '0');
  const iso = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(min)}:${pad(sec)}${offset}`;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? new Date(NaN) : d;
}

/** Extract raw timestamp parts from filename (no timezone applied) */
function extractFilenameParts(filename: string): [number, number, number, number, number, number] | null {
  const name = filename.replace(/\.[^.]+$/, '');

  let m = name.match(/(\d{4})([-_]?)(\d{2})\2(\d{2})[-_ ]?(\d{2})\2?(\d{2})\2?(\d{2})/);
  if (m) return [+m[1], +m[3], +m[4], +m[5], +m[6], +m[7]];

  m = name.match(/(\d{4})[-.](\d{2})[-.](\d{2})[-_ T](\d{2})[-.:](\d{2})[-.:](\d{2})/);
  if (m) return [+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]];

  m = name.match(/(\d{4})(\d{2})(\d{2})/);
  if (m && +m[1] >= 1990 && +m[1] <= 2099) return [+m[1], +m[2], +m[3], 0, 0, 0];

  return null;
}

// --- "Mark as correct" suppression -----------------------------------------
//
// Persisted in the asset's Immich description (a marker token) so it syncs
// across devices. The description arrives in the album load, so it doubles as
// the read source — no separate query or local cache needed.

const TZ_OK_MARKER = '[tz-ok]';

function isMarkedCorrect(asset: Asset): boolean {
  return (asset.exifInfo?.description ?? '').includes(TZ_OK_MARKER);
}

function addMarker(desc: string): string {
  if (desc.includes(TZ_OK_MARKER)) return desc;
  return desc.trim() ? `${desc.trim()} ${TZ_OK_MARKER}` : TZ_OK_MARKER;
}

function removeMarker(desc: string): string {
  return desc.split(TZ_OK_MARKER).join('').replace(/\s{2,}/g, ' ').trim();
}

/** Persist the marked-correct state to Immich (asset description). Updates the
 *  in-memory asset on success; returns false (and alerts) on failure. */
async function setMarkedCorrect(asset: Asset, value: boolean): Promise<boolean> {
  const current = asset.exifInfo?.description ?? '';
  if (isMarkedCorrect(asset) === value) return true;
  const next = value ? addMarker(current) : removeMarker(current);
  try {
    await api.updateAssetDescription(asset.id, next);
    if (asset.exifInfo) asset.exifInfo.description = next;
    else asset.exifInfo = { dateTimeOriginal: null, make: null, model: null, latitude: null, longitude: null, timeZone: null, description: next };
    return true;
  } catch (err) {
    alert(`Failed to update ${asset.originalFileName}: ${err}`);
    return false;
  }
}

export interface TzIssue {
  reason: 'gps' | 'filename';
  detail: string;
  suggestedIso: string;        // proposed offset-bearing dateTimeOriginal
  suggestedZone: string | null; // IANA zone when known (GPS), else null
}

/** Decide whether a photo's timezone looks wrong, GPS-first:
 *   1. If the photo has GPS, the location's zone is ground truth — warn when the
 *      stored offset differs, and suggest re-tagging to that zone (keeping the
 *      absolute instant). Correctly-tagged photos (incl. Pixel) self-suppress.
 *   2. Otherwise compare against the filename: consistent if it reconciles
 *      under EITHER convention — as a local wall-clock, or as a UTC instant
 *      (e.g. Pixel "PXL_" files). This needs no device detection and avoids
 *      false warnings even when EXIF make/model is stripped.
 *  Returns null when consistent or manually marked correct. */
function getTimezoneIssue(asset: Asset): TzIssue | null {
  if (isMarkedCorrect(asset)) return null;

  const dt = asset.exifInfo?.dateTimeOriginal;
  if (!dt) return null;
  const instant = Date.parse(dt);
  if (isNaN(instant)) return null;
  const storedOffMin = offsetMinOf(dt);

  // 1. GPS ground truth.
  const lat = asset.exifInfo?.latitude;
  const lon = asset.exifInfo?.longitude;
  if (lat != null && lon != null) {
    const zone = getTzNameFromCoords(lat, lon);
    const gpsOff = zone ? getOffsetForTzAt(zone, new Date(instant)) : null;
    if (zone && gpsOff != null) {
      if (offsetMinOf(gpsOff) === storedOffMin) return null; // zone matches location
      const newWall = localMs(dt) + (offsetMinOf(gpsOff) - storedOffMin) * 60_000;
      return {
        reason: 'gps',
        detail: `Tagged ${offsetLabelOf(dt)} but GPS places it in ${zone} (UTC${gpsOff}).`,
        suggestedIso: localMsToIso(newWall, gpsOff),
        suggestedZone: zone,
      };
    }
    return null; // GPS present but unresolved — don't nag
  }

  // 2. No GPS — reconcile with the filename under EITHER convention.
  const parts = extractFilenameParts(asset.originalFileName);
  if (!parts) return null;

  // Filename digits as a wall-clock instant (Date.UTC of the parsed parts).
  const fileWall = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
  if (Math.abs(fileWall - localMs(dt)) <= 60_000) return null; // matches local wall-clock
  if (Math.abs(fileWall - instant) <= 60_000) return null;     // matches as a UTC instant (Pixel)

  // Neither matches → most likely the filename is the true local time and the
  // offset label is wrong. Suggest relabeling so the displayed time equals the
  // filename while keeping the absolute capture instant.
  const offMin = Math.round((fileWall - instant) / 60_000);
  return {
    reason: 'filename',
    detail: `Filename time doesn't match the displayed time.`,
    suggestedIso: localMsToIso(fileWall, minutesToOffset(offMin)),
    suggestedZone: null,
  };
}

/** Apply a detected issue's suggestion to an asset (local state only). */
function applyTzSuggestion(asset: Asset, issue: TzIssue) {
  if (asset.exifInfo) {
    asset.exifInfo.dateTimeOriginal = issue.suggestedIso;
    asset.exifInfo.timeZone = issue.suggestedZone;
  } else {
    asset.exifInfo = {
      dateTimeOriginal: issue.suggestedIso, make: null, model: null,
      latitude: null, longitude: null, timeZone: issue.suggestedZone, description: null,
    };
  }
}

/** Populate the timezone add-dropdown and render chips */
function initTimezoneSelector() {
  const sel = document.getElementById('tz-add-select') as HTMLSelectElement;

  if (sel.dataset.initialized) {
    renderTzChips();
    return;
  }
  sel.dataset.initialized = 'true';

  const allOffsets = getAllOffsets();
  for (const offset of allOffsets) {
    const opt = document.createElement('option');
    opt.value = offset;
    opt.textContent = `UTC${offset}`;
    sel.appendChild(opt);
  }

  // Load saved or default to local tz
  const saved = localStorage.getItem('filename-tzs');
  if (saved) {
    try { activeTimezones = JSON.parse(saved); } catch { activeTimezones = [getLocalTzOffset()]; }
  }
  if (activeTimezones.length === 0) {
    activeTimezones = [getLocalTzOffset()];
    saveTzPreference();
  }

  sel.addEventListener('change', () => {
    const val = sel.value;
    if (val && !activeTimezones.includes(val)) {
      activeTimezones.push(val);
      saveTzPreference();
      renderTzChips();
      renderGrid();
    }
    // Reset back to placeholder after a tick so the browser finishes the event
    setTimeout(() => { sel.value = ''; }, 0);
  });

  renderTzChips();
}

function renderTzChips() {
  const container = document.getElementById('tz-chips')!;
  container.innerHTML = '';

  for (const tz of activeTimezones) {
    const chip = document.createElement('span');
    chip.className = 'tz-chip';

    const label = document.createElement('span');
    label.textContent = `UTC${tz}`;
    chip.appendChild(label);

    const remove = document.createElement('button');
    remove.className = 'tz-chip-remove';
    remove.textContent = '\u00d7';
    remove.addEventListener('click', () => {
      activeTimezones = activeTimezones.filter(t => t !== tz);
      if (activeTimezones.length === 0) activeTimezones = [getLocalTzOffset()];
      saveTzPreference();
      renderTzChips();
      renderGrid();
    });
    chip.appendChild(remove);

    container.appendChild(chip);
  }
}

export function initTimeline(immichApi: ImmichApi) {
  api = immichApi;
}

export function getAssets(): Asset[] {
  return assets;
}

export function clearSelection() {
  selected.clear();
  updateSelectionUI();
}

export async function loadAlbumAssets(albumId: string) {
  const grid = document.getElementById('timeline-grid')!;
  grid.innerHTML = '<div class="loading">Loading assets...</div>';

  const rawAssets = await api.getAlbumAssets(albumId);

  // Capture the untouched Immich fields for the per-card debug dump, since
  // normalization rewrites dateTimeOriginal in place below.
  rawAssets.forEach(a => {
    (a as AssetWithDebug)._debugRaw = {
      localDateTime: a.localDateTime,
      dateTimeOriginal: a.exifInfo?.dateTimeOriginal ?? null,
      timeZone: a.exifInfo?.timeZone ?? null,
    };
  });

  // Fold each photo's real offset into dateTimeOriginal (Immich sends it as UTC).
  rawAssets.forEach(normalizeAssetTime);

  // Sort descending (newest first by local wall-clock), nulls at end
  assets = rawAssets.sort(compareByInstant);

  // Build the visited-zone palette used to infer IANA names for offset-only photos.
  computeAlbumZones();

  selected.clear();

  const countEl = document.getElementById('asset-count')!;
  countEl.textContent = `(${assets.length} assets)`;

  initTimezoneSelector();
  renderGrid();
  setupKeyboardShortcuts();
  setupSelectFilter();

  const autofixBtn = document.getElementById('autofix-all-btn')!;
  autofixBtn.onclick = autofixSelected;
}

let selectFilterInit = false;

/** "Select ▾" dropdown — currently offers "select all with timezone", whose
 *  values are the distinct timezone labels present in the loaded album. */
function setupSelectFilter() {
  const btn = document.getElementById('select-filter-btn')!;
  const menu = document.getElementById('select-filter-menu')!;
  btn.classList.remove('hidden');

  btn.onclick = (e) => {
    e.stopPropagation();
    if (!menu.classList.contains('hidden')) {
      menu.classList.add('hidden');
      return;
    }
    buildSelectFilterMenu(menu);
    menu.classList.remove('hidden');
  };

  if (!selectFilterInit) {
    selectFilterInit = true;
    // Close the menu when clicking elsewhere.
    document.addEventListener('click', (e) => {
      if (menu.classList.contains('hidden')) return;
      if (menu.contains(e.target as Node) || e.target === btn) return;
      menu.classList.add('hidden');
    });
  }
}

function buildSelectFilterMenu(menu: HTMLElement) {
  menu.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'select-filter-header';
  header.textContent = 'Select all with timezone';
  menu.appendChild(header);

  // Group asset indices by their displayed timezone label.
  const groups = new Map<string, number[]>();
  assets.forEach((asset, i) => {
    if (!asset.exifInfo?.dateTimeOriginal) return;
    const label = tzLabelOf(asset);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(i);
  });

  if (groups.size === 0) {
    const empty = document.createElement('div');
    empty.className = 'select-filter-empty';
    empty.textContent = 'No timezones found';
    menu.appendChild(empty);
    return;
  }

  for (const label of [...groups.keys()].sort()) {
    const indices = groups.get(label)!;

    const item = document.createElement('button');
    item.className = 'select-filter-item';

    const name = document.createElement('span');
    name.textContent = label;

    const count = document.createElement('span');
    count.className = 'select-filter-count';
    count.textContent = String(indices.length);

    item.append(name, count);
    item.onclick = () => {
      selected = new Set(indices);
      lastClickedIndex = null;
      menu.classList.add('hidden');
      updateSelectionUI();
    };
    menu.appendChild(item);
  }
}

function setupKeyboardShortcuts() {
  document.onkeydown = (e) => {
    if (e.key === 'Escape' && selected.size > 0) {
      clearSelection();
    }
  };
}

function getDateKey(asset: Asset): string {
  const dt = asset.exifInfo?.dateTimeOriginal;
  if (!dt) return 'Unknown date';
  const p = localPartsOf(dt);
  if (!p) return 'Unknown date';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p[0]}-${pad(p[1])}-${pad(p[2])}`;
}

function formatDateHeading(key: string): string {
  if (key === 'Unknown date') return key;
  const d = new Date(key + 'T00:00:00');
  return d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

function getSelectedAssets(): Asset[] {
  return [...selected].map(i => assets[i]).filter(Boolean);
}

function getSelectedIssues(): { asset: Asset; issue: TzIssue }[] {
  const results: { asset: Asset; issue: TzIssue }[] = [];
  for (const i of selected) {
    const asset = assets[i];
    const issue = getTimezoneIssue(asset);
    if (issue) results.push({ asset, issue });
  }
  return results;
}

/** Mark every selected photo's timezone as correct (suppresses the warning). */
async function markSelectedCorrect() {
  const btn = document.getElementById('mark-correct-btn');
  const targets = [...selected].map(i => assets[i]);
  for (let i = 0; i < targets.length; i++) {
    if (btn) btn.textContent = `Marking ${i + 1}/${targets.length}...`;
    const ok = await setMarkedCorrect(targets[i], true);
    if (!ok) break;
  }
  selected.clear();
  renderGrid();
}

function updateAutofixButton() {
  const btn = document.getElementById('autofix-all-btn')!;
  if (selected.size === 0) {
    btn.classList.add('hidden');
    return;
  }
  const count = getSelectedIssues().length;
  if (count > 0) {
    btn.classList.remove('hidden');
    btn.textContent = `Fix Selected (${count})`;
  } else {
    btn.classList.add('hidden');
  }
}

async function autofixSelected() {
  const issues = getSelectedIssues();
  if (issues.length === 0) return;

  const btn = document.getElementById('autofix-all-btn')!;
  btn.setAttribute('disabled', 'true');

  for (let i = 0; i < issues.length; i++) {
    btn.textContent = `Fixing ${i + 1}/${issues.length}...`;
    const { asset, issue } = issues[i];
    try {
      await api.updateAssetTimestamp(asset.id, issue.suggestedIso);
      applyTzSuggestion(asset, issue);
    } catch (err) {
      alert(`Failed on ${asset.originalFileName}: ${err}`);
      break;
    }
  }

  resortAssets();
  selected.clear();
  btn.removeAttribute('disabled');
  renderGrid();
}

function renderGrid() {
  const container = document.getElementById('timeline-grid')!;
  container.innerHTML = '';

  let currentDay = '';

  assets.forEach((asset, index) => {
    const day = getDateKey(asset);
    if (day !== currentDay) {
      currentDay = day;
      const header = document.createElement('div');
      header.className = 'day-header';
      header.textContent = formatDateHeading(day);
      container.appendChild(header);

      const row = document.createElement('div');
      row.className = 'day-row';
      row.dataset.day = day;
      container.appendChild(row);
    }

    const row = container.querySelector(`.day-row[data-day="${CSS.escape(currentDay)}"]`) as HTMLElement;
    const card = createAssetCard(asset, index);
    row.appendChild(card);
  });

  updateSelectionUI();
  updateAutofixButton();
}

function updateSelectionUI() {
  const container = document.getElementById('timeline-grid')!;
  const hasSelection = selected.size > 0;

  container.querySelectorAll('.asset-card').forEach((card) => {
    const el = card as HTMLElement;
    const index = parseInt(el.dataset.index!);
    el.classList.toggle('selected', selected.has(index));
  });

  container.querySelectorAll('.pin-zone').forEach((zone) => {
    (zone as HTMLElement).classList.toggle('pin-active', hasSelection);
  });

  let toolbar = document.getElementById('selection-toolbar');
  if (hasSelection) {
    if (!toolbar) {
      toolbar = document.createElement('div');
      toolbar.id = 'selection-toolbar';
      document.getElementById('timeline-container')!.prepend(toolbar);
    }
    toolbar.innerHTML = `
      <span>${selected.size} photo${selected.size > 1 ? 's' : ''} selected — hover between images and click the pin to place</span>
      <div class="toolbar-actions">
        <button id="change-tz-btn">Change Timezone</button>
        <button id="mark-correct-btn">Mark Correct</button>
        <button id="clear-selection-btn">Clear (Esc)</button>
      </div>
    `;
    document.getElementById('change-tz-btn')!.onclick = () => showTimezoneModal(getSelectedAssets());
    document.getElementById('mark-correct-btn')!.onclick = markSelectedCorrect;
    document.getElementById('clear-selection-btn')!.onclick = clearSelection;
  } else if (toolbar) {
    toolbar.remove();
  }

  updateAutofixButton();
}

function showQuickfixModal(asset: Asset) {
  const parts = extractFilenameParts(asset.originalFileName);

  const modal = document.getElementById('quickfix-modal')!;
  const headingEl = document.querySelector('#quickfix-content h2')!;
  const filenameEl = document.getElementById('quickfix-filename')!;
  const currentEl = document.getElementById('quickfix-current')!;
  const optionsEl = document.getElementById('quickfix-options')!;
  const buttonsEl = document.getElementById('quickfix-buttons')!;
  const cancelBtn = document.getElementById('quickfix-cancel')!;
  const backdrop = document.getElementById('quickfix-backdrop')!;

  headingEl.textContent = 'Fix Timezone';
  filenameEl.textContent = asset.originalFileName;

  const exifDt = asset.exifInfo?.dateTimeOriginal;
  currentEl.textContent = exifDt ? `Current: ${formatDateTime(exifDt)} ${tzLabelOf(asset)}` : 'No EXIF timestamp';

  const cleanup = () => {
    modal.classList.add('hidden');
    cancelBtn.onclick = null;
    backdrop.onclick = null;
    document.getElementById('quickfix-mark-correct')?.remove();
  };

  /** Persist a fix (offset-bearing ISO + zone) and refresh. */
  const applyFix = async (btn: HTMLButtonElement, iso: string, zone: string | null) => {
    const restore = btn.innerHTML;
    btn.textContent = 'Applying...';
    btn.setAttribute('disabled', 'true');
    try {
      await api.updateAssetTimestamp(asset.id, iso);
      if (asset.exifInfo) {
        asset.exifInfo.dateTimeOriginal = iso;
        asset.exifInfo.timeZone = zone;
      } else {
        asset.exifInfo = { dateTimeOriginal: iso, make: null, model: null, latitude: null, longitude: null, timeZone: zone, description: null };
      }
      resortAssets();
      cleanup();
      renderGrid();
    } catch (err) {
      alert(`Failed to update: ${err}`);
      btn.removeAttribute('disabled');
      btn.innerHTML = restore;
    }
  };

  const addOption = (label: string, time: string, iso: string, zone: string | null, cls?: string) => {
    const btn = document.createElement('button');
    btn.className = 'quickfix-option' + (cls ? ` ${cls}` : '');
    const tzLabel = document.createElement('span');
    tzLabel.className = 'quickfix-tz';
    tzLabel.textContent = label;
    const timeLabel = document.createElement('span');
    timeLabel.className = 'quickfix-time';
    timeLabel.textContent = time;
    btn.append(tzLabel, timeLabel);
    btn.addEventListener('click', () => applyFix(btn, iso, zone));
    optionsEl.appendChild(btn);
  };

  optionsEl.innerHTML = '';

  // 1. The detected suggestion (GPS re-tag or filename-based) — highlighted.
  const issue = getTimezoneIssue(asset);
  if (issue) {
    const label = issue.suggestedZone
      ? `✨ ${issue.suggestedZone} (UTC${offsetOf(issue.suggestedIso)})`
      : `✨ Suggested (UTC${offsetOf(issue.suggestedIso)})`;
    addOption(label, formatDateTime(issue.suggestedIso), issue.suggestedIso, issue.suggestedZone, 'quickfix-option-gps');
  }

  // 2. Manual override: interpret the filename in each candidate timezone.
  if (parts) {
    const seedDate = makeDateWithOffset(...parts, '+00:00');
    const gpsTz = !isNaN(seedDate.getTime()) ? getGpsTimezoneForAsset(asset, seedDate) : null;

    const ordered: string[] = [];
    if (gpsTz) ordered.push(gpsTz.offset);
    const savedLastTz = lastQuickfixTz || localStorage.getItem('quickfix-last-tz');
    if (savedLastTz) ordered.push(savedLastTz);
    ordered.push('+00:00');
    for (const tz of activeTimezones) ordered.push(tz);

    const seen = new Set<string>();
    for (const tz of ordered) {
      if (seen.has(tz)) continue;
      seen.add(tz);
      const date = makeDateWithOffset(...parts, tz);
      if (isNaN(date.getTime())) continue;
      const iso = partsToIso(parts, tz);
      const isGps = gpsTz && tz === gpsTz.offset;
      const label = isGps ? `\u{1F4CD} ${gpsTz!.name} (UTC${tz})` : `UTC${tz}`;
      // Offset picks have no IANA name (clear it); GPS picks keep the zone name.
      addOption(label, formatDateTime(iso), iso, isGps ? gpsTz!.name : null,
        isGps ? 'quickfix-option-gps' : (tz === savedLastTz ? 'quickfix-option-last' : undefined));
    }
  }

  // "Mark as correct" suppresses the warning without changing anything.
  const markBtn = document.createElement('button');
  markBtn.id = 'quickfix-mark-correct';
  markBtn.textContent = 'Mark as correct';
  markBtn.onclick = async () => {
    markBtn.textContent = 'Saving...';
    markBtn.setAttribute('disabled', 'true');
    const ok = await setMarkedCorrect(asset, true);
    if (ok) { cleanup(); renderGrid(); }
    else { markBtn.textContent = 'Mark as correct'; markBtn.removeAttribute('disabled'); }
  };
  buttonsEl.prepend(markBtn);

  modal.classList.remove('hidden');
  cancelBtn.onclick = cleanup;
  backdrop.onclick = cleanup;
}

let tzModalOptionsInit = false;

/** Bulk-edit the timezone of the selected photos.
 *
 *  The "Shift (hours)" field controls how the displayed wall-clock time moves
 *  when the new offset is applied:
 *   - Auto (default): shift = targetOffset − photo's current offset, computed
 *     per photo, so the absolute instant is preserved (only the label changes).
 *   - Manual (user types a number): that exact shift is applied to every photo.
 *     0 means "relabel the timezone only, leave the wall-clock time as-is".
 */
function showTimezoneModal(targetAssets: Asset[]) {
  const modal = document.getElementById('tz-modal')!;
  const sub = document.getElementById('tz-sub')!;
  const targetSelect = document.getElementById('tz-target-select') as HTMLSelectElement;
  const shiftInput = document.getElementById('tz-shift-input') as HTMLInputElement;
  const resetBtn = document.getElementById('tz-shift-reset') as HTMLButtonElement;
  const hint = document.getElementById('tz-shift-hint')!;
  const preview = document.getElementById('tz-preview')!;
  const cancelBtn = document.getElementById('tz-cancel') as HTMLButtonElement;
  const applyBtn = document.getElementById('tz-apply') as HTMLButtonElement;
  const backdrop = document.getElementById('tz-backdrop')!;

  // Only photos with a parseable timestamp can be shifted.
  const dated = targetAssets.filter(a => {
    const dt = a.exifInfo?.dateTimeOriginal;
    return dt && localPartsOf(dt) !== null;
  });
  const skipped = targetAssets.length - dated.length;

  // Populate the IANA timezone dropdown once.
  if (!tzModalOptionsInit) {
    tzModalOptionsInit = true;
    for (const zone of listIanaZones()) {
      const opt = document.createElement('option');
      opt.value = zone;
      opt.textContent = zone;
      targetSelect.appendChild(opt);
    }
  }
  // Default to the album's most-visited (inferred) zone, else the browser's zone.
  targetSelect.value = albumZones[0] || browserTimeZone();

  // The chosen zone's offset (minutes) at a given photo's instant — DST-aware.
  function targetOffMinFor(a: Asset): number {
    const dt = a.exifInfo!.dateTimeOriginal!;
    const off = getOffsetForTzAt(targetSelect.value, new Date(Date.parse(dt)));
    return off != null ? offsetMinOf(off) : 0;
  }

  // `dirty` = the user has manually edited the shift field.
  let dirty = false;

  /** The single shift (hours) that keeps the absolute time, IF every selected
   *  photo resolves to the same shift. Null when they differ (e.g. across DST). */
  function autoSharedShift(): number | null {
    const shifts = new Set(
      dated.map(a => (targetOffMinFor(a) - offsetMinOf(a.exifInfo!.dateTimeOriginal!)) / 60),
    );
    return shifts.size === 1 ? [...shifts][0] : null;
  }

  function refreshShiftField() {
    if (dirty) return;
    const s = autoSharedShift();
    if (s === null) {
      shiftInput.value = '';
      shiftInput.placeholder = 'auto (varies)';
    } else {
      shiftInput.value = String(s);
      shiftInput.placeholder = '';
    }
  }

  /** Resulting offset-bearing ISO for one photo under the current settings. */
  function computeNewIso(a: Asset): string {
    const dt = a.exifInfo!.dateTimeOriginal!;
    const targetMin = targetOffMinFor(a);
    const manual = dirty && shiftInput.value.trim() !== '';
    const shiftMin = manual
      ? parseFloat(shiftInput.value) * 60
      : targetMin - offsetMinOf(dt); // maintain absolute time
    return localMsToIso(localMs(dt) + shiftMin * 60_000, minutesToOffset(targetMin));
  }

  function renderHint() {
    const manual = dirty && shiftInput.value.trim() !== '';
    if (manual) {
      const h = parseFloat(shiftInput.value);
      hint.textContent = h === 0
        ? 'Relabel timezone only — wall-clock time is left unchanged.'
        : `Each photo's time is shifted by ${h > 0 ? '+' : ''}${h}h, then tagged with the new offset.`;
    } else {
      hint.textContent = 'Keeping the absolute time: the displayed time moves to match the new offset.';
    }
  }

  function renderPreview() {
    preview.innerHTML = '';
    if (dated.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tz-preview-empty';
      empty.textContent = 'None of the selected photos have a timestamp to change.';
      preview.appendChild(empty);
      applyBtn.setAttribute('disabled', 'true');
      return;
    }
    applyBtn.removeAttribute('disabled');

    const LIMIT = 12;
    for (const a of dated.slice(0, LIMIT)) {
      const dt = a.exifInfo!.dateTimeOriginal!;
      const newIso = computeNewIso(a);

      const row = document.createElement('div');
      row.className = 'tz-preview-row';

      const name = document.createElement('span');
      name.className = 'tz-preview-name';
      name.textContent = a.originalFileName;
      name.title = a.originalFileName;

      const oldEl = document.createElement('span');
      oldEl.className = 'tz-preview-old';
      oldEl.textContent = `${formatDateTime(dt)} ${tzLabelOf(a)}`;

      const arrow = document.createElement('span');
      arrow.className = 'tz-preview-arrow';
      arrow.textContent = '→';

      const newEl = document.createElement('span');
      newEl.className = 'tz-preview-new';
      newEl.textContent = `${formatDateTime(newIso)} ${targetSelect.value} (${offsetLabelOf(newIso)})`;

      row.append(name, oldEl, arrow, newEl);
      preview.appendChild(row);
    }
    if (dated.length > LIMIT) {
      const more = document.createElement('div');
      more.className = 'tz-preview-more';
      more.textContent = `…and ${dated.length - LIMIT} more`;
      preview.appendChild(more);
    }
  }

  function update() {
    refreshShiftField();
    renderHint();
    renderPreview();
  }

  sub.textContent = `${dated.length} photo${dated.length === 1 ? '' : 's'}`
    + (skipped > 0 ? ` (${skipped} without a timestamp skipped)` : '');

  targetSelect.onchange = update;
  shiftInput.oninput = () => { dirty = true; renderHint(); renderPreview(); };
  resetBtn.onclick = () => { dirty = false; update(); };

  update();
  modal.classList.remove('hidden');

  const cleanup = () => {
    modal.classList.add('hidden');
    targetSelect.onchange = null;
    shiftInput.oninput = null;
    resetBtn.onclick = null;
    cancelBtn.onclick = null;
    applyBtn.onclick = null;
    backdrop.onclick = null;
    applyBtn.textContent = 'Apply';
    applyBtn.removeAttribute('disabled');
  };

  cancelBtn.onclick = cleanup;
  backdrop.onclick = cleanup;

  applyBtn.onclick = async () => {
    const zone = targetSelect.value;
    applyBtn.setAttribute('disabled', 'true');
    for (let i = 0; i < dated.length; i++) {
      applyBtn.textContent = `Applying (${i + 1}/${dated.length})...`;
      const asset = dated[i];
      const newTime = computeNewIso(asset);
      try {
        await api.updateAssetTimestamp(asset.id, newTime);
        asset.exifInfo!.dateTimeOriginal = newTime;
        asset.exifInfo!.timeZone = zone; // render the chosen IANA name
      } catch (err) {
        alert(`Failed on ${asset.originalFileName}: ${err}`);
        break;
      }
    }
    resortAssets();
    cleanup();
    selected.clear();
    renderGrid();
  };
}

function resortAssets() {
  assets.sort(compareByInstant);
}

function createPinZone(insertIndex: number): HTMLElement {
  const zone = document.createElement('div');
  zone.className = 'pin-zone';
  zone.dataset.insertIndex = String(insertIndex);

  // The pin: a circle with + on top, a needle line going down
  const pin = document.createElement('div');
  pin.className = 'pin';

  const circle = document.createElement('div');
  circle.className = 'pin-circle';
  circle.textContent = '+';

  const needle = document.createElement('div');
  needle.className = 'pin-needle';

  pin.appendChild(circle);
  pin.appendChild(needle);
  zone.appendChild(pin);

  zone.addEventListener('click', (e) => {
    e.stopPropagation();
    if (selected.size === 0) return;
    handleInsert(insertIndex);
  });

  return zone;
}

function createAssetCard(asset: Asset, index: number): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'card-wrapper';

  // Pin zone on the left
  wrapper.appendChild(createPinZone(index));

  const card = document.createElement('div');
  card.className = 'asset-card';
  card.dataset.index = String(index);

  const img = document.createElement('img');
  img.alt = asset.originalFileName;
  img.loading = 'lazy';
  api.getThumbnailUrl(asset.id).then(url => { img.src = url; });

  const info = document.createElement('div');
  info.className = 'asset-info';

  const name = document.createElement('span');
  name.className = 'asset-name';
  name.textContent = asset.originalFileName;
  name.title = asset.originalFileName;

  const time = document.createElement('span');
  time.className = 'asset-time';
  const dt = asset.exifInfo?.dateTimeOriginal;
  time.textContent = dt ? formatDateTime(dt) : 'No date';

  info.appendChild(name);
  info.appendChild(time);

  if (dt) {
    const offset = document.createElement('span');
    offset.className = 'asset-offset';
    offset.textContent = tzLabelOf(asset);
    info.appendChild(offset);
  }

  card.appendChild(img);
  card.appendChild(info);

  // Per-card "⋮" menu (debug actions).
  const menuBtn = document.createElement('button');
  menuBtn.className = 'card-menu-btn';
  menuBtn.textContent = '⋮';
  menuBtn.title = 'More';
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showCardMenu(menuBtn, asset);
  });
  card.appendChild(menuBtn);

  // Flag a likely-wrong timezone (GPS-first, see getTimezoneIssue).
  const issue = getTimezoneIssue(asset);
  if (issue) {
    const badge = document.createElement('div');
    badge.className = 'automove-badge';
    badge.title = `${issue.detail} — click to fix`;
    badge.textContent = '!';
    badge.addEventListener('click', (e) => {
      e.stopPropagation();
      showQuickfixModal(asset);
    });
    card.appendChild(badge);
  } else if (isMarkedCorrect(asset)) {
    const badge = document.createElement('div');
    badge.className = 'marked-badge';
    badge.title = 'Timezone marked correct — click to unmark';
    badge.textContent = '✓';
    badge.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ok = await setMarkedCorrect(asset, false);
      if (ok) renderGrid();
    });
    card.appendChild(badge);
  }

  card.addEventListener('click', (e) => {
    if (e.shiftKey && lastClickedIndex !== null) {
      // Range select from lastClickedIndex to current
      const from = Math.min(lastClickedIndex, index);
      const to = Math.max(lastClickedIndex, index);
      for (let i = from; i <= to; i++) {
        selected.add(i);
      }
    } else {
      if (selected.has(index)) {
        selected.delete(index);
      } else {
        selected.add(index);
      }
    }
    lastClickedIndex = index;
    updateSelectionUI();
  });

  wrapper.appendChild(card);

  // Pin zone on the right for the last card
  if (index === assets.length - 1) {
    wrapper.appendChild(createPinZone(index + 1));
  }

  return wrapper;
}

function handleInsert(insertIndex: number) {
  const selectedIndices = [...selected].sort((a, b) => a - b);
  const movedAssets = selectedIndices.map(i => assets[i]);

  const remaining = assets.filter((_, i) => !selected.has(i));

  let adjustedIndex = insertIndex;
  for (const si of selectedIndices) {
    if (si < insertIndex) adjustedIndex--;
  }

  const beforeAsset = adjustedIndex > 0 ? remaining[adjustedIndex - 1] : null;
  const afterAsset = adjustedIndex < remaining.length ? remaining[adjustedIndex] : null;

  showSliderModal(api, movedAssets, beforeAsset, afterAsset, () => {
    selected.clear();
    renderGrid();
  });
}

/** Format a photo's embedded wall-clock time ("YYYY-MM-DD HH:MM:SS"),
 *  independent of the browser's timezone. */
export function formatDateTime(isoString: string): string {
  const p = localPartsOf(isoString);
  if (!p) return isoString;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p[0]}-${pad(p[1])}-${pad(p[2])} ${pad(p[3])}:${pad(p[4])}:${pad(p[5])}`;
}
