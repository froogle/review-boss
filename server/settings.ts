import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { DEFAULT_THEME, FONT_SCALE, isTheme } from '../shared/themes';
import type { Db } from './db';
import { readStoredJson } from './json';

// User settings (#27), one row. A NULL column means "not set": the default applies. Roots default
// to the server's `roots` option (REVIEW_BOSS_ROOTS), so a root saved in the UI wins over the env.
export interface Settings {
  theme: string;
  fontScale: number;
  roots: string[];
  scanDepth: number;
  checkForUpdates: boolean;
}

// GET/PUT /api/settings: the settings plus the running version, for the Settings panel.
export type SettingsResponse = Settings & { version: string };

const DEFAULT_SCAN_DEPTH = 3;
const SCAN_DEPTH = { min: 1, max: 6 };

export class SettingsError extends Error {
  constructor(
    readonly field: keyof Settings | null,
    message: string,
  ) {
    super(message);
  }
}

interface Row {
  theme: string | null;
  font_scale: number | null;
  roots: string | null;
  scan_depth: number | null;
  check_for_updates: number | null;
}

const NOT_SET: Row = {
  theme: null,
  font_scale: null,
  roots: null,
  scan_depth: null,
  check_for_updates: null,
};

// Stored as 0/1; NULL (never saved) means on.
const checksUpdates = (column: number | null) => column !== 0;

export function getSettings(db: Db, defaultRoots: string[]): Settings {
  const { theme, font_scale, roots, scan_depth, check_for_updates } =
    db
      .prepare<[], Row>(
        'SELECT theme, font_scale, roots, scan_depth, check_for_updates FROM settings WHERE id = 1',
      )
      .get() ?? NOT_SET;
  return {
    theme: theme !== null && isTheme(theme) ? theme : DEFAULT_THEME,
    fontScale: font_scale ?? FONT_SCALE.default,
    // Saved by updateSettings as JSON.stringify(string[]).
    roots: roots === null || roots === '' ? defaultRoots : readStoredJson<string[]>(roots),
    scanDepth: scan_depth ?? DEFAULT_SCAN_DEPTH,
    checkForUpdates: checksUpdates(check_for_updates),
  };
}

// Validates the whole patch before saving any of it. Throws SettingsError.
export async function updateSettings(
  db: Db,
  defaultRoots: string[],
  patch: Record<string, unknown>,
): Promise<Settings> {
  const unknown = Object.keys(patch).find(
    (k) => !['theme', 'fontScale', 'roots', 'scanDepth', 'checkForUpdates'].includes(k),
  );
  if (unknown !== undefined && unknown !== '')
    throw new SettingsError(null, `Unknown setting: ${unknown}`);
  const theme = checkTheme(patch['theme']);
  const fontScale = checkFontScale(patch['fontScale']);
  const scanDepth = checkScanDepth(patch['scanDepth']);
  const checkForUpdates = checkCheckForUpdates(patch['checkForUpdates']);
  const { roots } = patch;
  const cleanRoots = roots === undefined ? undefined : await checkRoots(roots);

  const current = getSettings(db, defaultRoots);
  const row = db
    .prepare<[], { roots: string | null }>('SELECT roots FROM settings WHERE id = 1')
    .get();
  db.prepare(
    // Not skipped_version: the skip route owns it, and naming it here would rewrite it.
    `INSERT INTO settings (id, theme, font_scale, roots, scan_depth, check_for_updates)
       VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET theme = excluded.theme, font_scale = excluded.font_scale,
       roots = excluded.roots, scan_depth = excluded.scan_depth,
       check_for_updates = excluded.check_for_updates`,
  ).run(
    theme ?? current.theme,
    Math.round((fontScale ?? current.fontScale) * 100) / 100,
    cleanRoots ? JSON.stringify(cleanRoots) : (row?.roots ?? null),
    scanDepth ?? current.scanDepth,
    (checkForUpdates ?? current.checkForUpdates) ? 1 : 0,
  );
  return getSettings(db, defaultRoots);
}

function checkTheme(theme: unknown): string | undefined {
  if (theme !== undefined && (typeof theme !== 'string' || !isTheme(theme))) {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- the message echoes whatever was sent, objects included, as it always has
    throw new SettingsError('theme', `Unknown theme: ${String(theme)}`);
  }
  return theme;
}

function checkFontScale(fontScale: unknown): number | undefined {
  if (
    fontScale !== undefined &&
    (typeof fontScale !== 'number' || !(fontScale >= FONT_SCALE.min && fontScale <= FONT_SCALE.max))
  ) {
    throw new SettingsError(
      'fontScale',
      `Font scale must be between ${FONT_SCALE.min} and ${FONT_SCALE.max}`,
    );
  }
  return fontScale;
}

function checkScanDepth(scanDepth: unknown): number | undefined {
  if (
    scanDepth !== undefined &&
    (typeof scanDepth !== 'number' ||
      !Number.isSafeInteger(scanDepth) ||
      scanDepth < SCAN_DEPTH.min ||
      scanDepth > SCAN_DEPTH.max)
  ) {
    throw new SettingsError(
      'scanDepth',
      `Scan depth must be a whole number from ${SCAN_DEPTH.min} to ${SCAN_DEPTH.max}`,
    );
  }
  return scanDepth;
}

// The update check's preferences (#8). skipped_version is in the settings row but not in Settings:
// only POST /api/update/skip writes it, and only the update check reads it.
export interface UpdatePrefs {
  checkForUpdates: boolean;
  skippedVersion: string | null; // bare "X.Y.Z"
}

export function getUpdatePrefs(db: Db): UpdatePrefs {
  const row = db
    .prepare<[], { check_for_updates: number | null; skipped_version: string | null }>(
      'SELECT check_for_updates, skipped_version FROM settings WHERE id = 1',
    )
    .get();
  return {
    checkForUpdates: checksUpdates(row?.check_for_updates ?? null),
    skippedVersion: row?.skipped_version ?? null,
  };
}

export function skipVersion(db: Db, version: string): void {
  db.prepare(
    `INSERT INTO settings (id, skipped_version) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET skipped_version = excluded.skipped_version`,
  ).run(version);
}

function checkCheckForUpdates(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new SettingsError('checkForUpdates', 'Check for updates must be true or false');
  }
  return value;
}

// In order: the first bad root is the one reported.
async function checkRoots(roots: unknown): Promise<string[]> {
  if (
    !Array.isArray(roots) ||
    roots.length === 0 ||
    !roots.every((r): r is string => typeof r === 'string')
  ) {
    throw new SettingsError('roots', 'Give at least one folder to scan');
  }
  const checked: string[] = [];
  for (const given of roots) {
    const path = given.trim();
    if (!isAbsolute(path)) throw new SettingsError('roots', `${path} must be an absolute path`);
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new SettingsError('roots', `${path} does not exist`);
    }
    if (!info.isDirectory()) throw new SettingsError('roots', `${path} is not a directory`);
    checked.push(resolve(path));
  }
  return checked;
}
