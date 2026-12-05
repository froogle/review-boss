import { type JSX, type SubmitEvent, useEffect, useId, useRef, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { ApiError, getJson, putJson, type Repo } from './api';
import { TextSize, ThemeGrid } from './Appearance';
import { Spinner } from './Spinner';

// Settings (#27): the gear at the bottom left of every screen opens a panel with text size,
// colour theme and the folders scanned for repos. Theme and text size apply at once and are
// cached in localStorage so web/index.html's inline script can apply them before first paint
// (keep CACHE_KEY in sync there); the server (GET/PUT /api/settings) is the source of truth.

export interface Settings {
  theme: string;
  fontScale: number;
  roots: string[];
  scanDepth: number;
  checkForUpdates: boolean;
  version: string; // the running review-boss version, sent with the settings (read-only)
}

const CACHE_KEY = 'review-boss.settings';

function applyAppearance(theme: string, fontScale: number) {
  document.documentElement.dataset['theme'] = theme;
  document.documentElement.style.setProperty('--font-scale', String(fontScale));
}

function cache(theme: string, fontScale: number) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ theme, fontScale }));
  } catch {
    // storage blocked: the server copy still applies after load
  }
}

const put = (patch: Partial<Settings>) => putJson<Settings>('/api/settings', patch);

// The gear and its popover; the settings themselves come from useSettings, held by the app.
export function SettingsButton({
  settings,
  setSettings,
  error,
  change,
  onRepos,
}: SettingsState & { onRepos: (repos: Repo[]) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const gear = useRef<HTMLButtonElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !dock.current?.contains(e.target)) close(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  });

  function close(refocus = true) {
    setOpen(false);
    if (settings) applyAppearance(settings.theme, settings.fontScale); // drop any hover preview
    if (refocus) gear.current?.focus();
  }

  return (
    <div className="settings-dock" ref={dock}>
      {open && (
        <div
          role="dialog"
          id={panelId}
          aria-label="Settings"
          className="settings-panel"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              close();
            }
          }}
        >
          <div className="settings-head">
            <h2>Settings</h2>
            <button
              className="btn-subtle"
              aria-label="Close settings"
              onClick={() => close()}
              autoFocus
            >
              ✕
            </button>
          </div>
          {error !== null && <p role="alert">{error}</p>}
          {settings === null ? (
            <p className="muted">
              <Spinner /> Loading settings…
            </p>
          ) : (
            <SettingsSections
              settings={settings}
              onChange={change}
              onSaved={setSettings}
              onRepos={onRepos}
            />
          )}
        </div>
      )}
      <button
        ref={gear}
        className="settings-gear"
        aria-label="Settings"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <GearIcon />
      </button>
    </div>
  );
}

// The panel's sections: text size, theme (hovering or focusing a swatch previews it), repos and
// the update check.
function SettingsSections({
  settings,
  onChange,
  onSaved,
  onRepos,
}: {
  settings: Settings;
  onChange: (patch: SettingsPatch) => void;
  onSaved: (s: Settings) => void;
  onRepos: (repos: Repo[]) => void;
}) {
  return (
    <>
      <TextSize scale={settings.fontScale} onChange={(fontScale) => onChange({ fontScale })} />
      <ThemeGrid
        selected={settings.theme}
        onPick={(theme) => onChange({ theme })}
        onPreview={(theme) => applyAppearance(theme ?? settings.theme, settings.fontScale)}
      />
      <RepoFolders settings={settings} onSaved={onSaved} onRepos={onRepos} />
      <label className="row">
        <input
          type="checkbox"
          checked={settings.checkForUpdates}
          onChange={(e) => onChange({ checkForUpdates: e.target.checked })}
        />
        Check for updates
      </label>
      <p className="muted">review-boss v{settings.version}</p>
    </>
  );
}

type SettingsPatch = { theme: string } | { fontScale: number } | { checkForUpdates: boolean };

interface SettingsState {
  settings: Settings | null;
  setSettings: (s: Settings) => void;
  error: string | null;
  change: (patch: SettingsPatch) => void;
}

// The settings, from the server; `change` applies a new theme or text size and saves it. The app
// holds the one copy (#34) and hands it to the gear.
export function useSettings(): SettingsState {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<Settings>('/api/settings').then(
      (s) => {
        setSettings(s);
        applyAppearance(s.theme, s.fontScale);
        cache(s.theme, s.fontScale);
      },
      () => {
        // keep the cached appearance; the panel shows the load error when opened
      },
    );
  }, []);

  // Theme, text size and Check for updates: apply straight away, then save.
  function change(patch: SettingsPatch) {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    applyAppearance(next.theme, next.fontScale);
    cache(next.theme, next.fontScale);
    setError(null);
    put(patch).catch((e: unknown) => setError(`Could not save: ${errorMessage(e)}`));
  }

  return { settings, setSettings, error, change };
}

function GearIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path
        fill="currentColor"
        d="M19.4 13a7.6 7.6 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.4 7.4 0 0 0-1.7-1L15 3.3h-4l-.4 2.6a7.4 7.4 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.6 7.6 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.4 7.4 0 0 0 1.7 1l.4 2.6h4l.4-2.6a7.4 7.4 0 0 0 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"
        transform="translate(-1 0)"
      />
    </svg>
  );
}

// The saved folders and depth, for telling when they change.
function folders(s: Settings): string {
  return `${s.roots.join('\n')}\n${s.scanDepth}`;
}

// The repo-folder form; also shown on the picker under Change (#36).
export function RepoFolders({
  settings,
  onSaved,
  onRepos,
}: {
  settings: Settings;
  onSaved: (s: Settings) => void;
  onRepos: (repos: Repo[]) => void;
}): JSX.Element {
  const [roots, setRoots] = useState(settings.roots.join('\n'));
  const [depth, setDepth] = useState(String(settings.scanDepth));
  const [busy, setBusy] = useState<'save' | 'scan' | null>(null);
  const [error, setError] = useState<{ field?: string | undefined; message: string } | null>(null);
  const [found, setFound] = useState<string | null>(null);
  // The form shows the folders as last saved (#27). Saved elsewhere (the other folder form), they
  // also drop this form's old result; this form's own save keeps its result.
  const [shown, setShown] = useState(folders(settings));
  function show(s: Settings) {
    setShown(folders(s));
    setRoots(s.roots.join('\n'));
    setDepth(String(s.scanDepth));
  }
  if (shown !== folders(settings)) {
    show(settings);
    setError(null);
    setFound(null);
  }
  const headingId = useId();
  const helpId = useId();

  async function rescan() {
    const repos = await getJson<Repo[]>('/api/repos');
    onRepos(repos);
    setFound(`Found ${repos.length} repo${repos.length === 1 ? '' : 's'}`);
  }

  async function run(kind: 'save' | 'scan', work: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    setFound(null);
    try {
      await work();
    } catch (e) {
      setError({
        field:
          e instanceof ApiError && typeof e.data['field'] === 'string'
            ? e.data['field']
            : undefined,
        message: errorMessage(e),
      });
    } finally {
      setBusy(null);
    }
  }

  function save(e: SubmitEvent) {
    e.preventDefault();
    const list = roots
      .split('\n')
      .map((r) => r.trim())
      .filter(Boolean);
    void run('save', async () => {
      const saved = await put({ roots: list, scanDepth: Number(depth) });
      show(saved);
      onSaved(saved);
      await rescan();
    });
  }

  return (
    <section className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId}>Repos</h3>
      <form className="stack" onSubmit={save}>
        <label className="stack">
          <span>Repo folders</span>
          <textarea
            rows={2}
            className="mono"
            value={roots}
            spellCheck={false}
            aria-invalid={error?.field === 'roots' || undefined}
            aria-describedby={helpId}
            onChange={(e) => setRoots(e.target.value)}
          />
        </label>
        <small id={helpId} className="muted">
          Absolute paths, one per line. Only git repos inside these folders are listed.
        </small>
        <label className="row">
          <span className="grow">Folder depth to search</span>
          <input
            type="number"
            min={1}
            max={6}
            value={depth}
            aria-invalid={error?.field === 'scanDepth' || undefined}
            onChange={(e) => setDepth(e.target.value)}
          />
        </label>
        {error && <p role="alert">{error.message}</p>}
        {found !== null && <p role="status">{found}</p>}
        <div className="row">
          <button type="submit" disabled={busy !== null}>
            {busy === 'save' && <Spinner />} Save folders
          </button>
          <button type="button" disabled={busy !== null} onClick={() => void run('scan', rescan)}>
            {busy === 'scan' && <Spinner />} Rescan
          </button>
        </div>
      </form>
    </section>
  );
}
