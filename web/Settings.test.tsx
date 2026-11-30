import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseApiJson } from './api';
import { App } from './App';

const html = document.documentElement;
const scale = () => html.style.getPropertyValue('--font-scale');

beforeEach(() => {
  localStorage.clear();
  delete html.dataset['theme'];
  html.style.removeProperty('--font-scale');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

interface Saved {
  theme: string;
  fontScale: number;
  roots: string[];
  scanDepth: number;
}

// The JSON body the UI sent.
function sentBody(init?: RequestInit): string {
  if (typeof init?.body !== 'string') throw new TypeError('expected a JSON request body');
  return init.body;
}

// What the UI cached for the next first paint.
function cached(): unknown {
  const raw = localStorage.getItem('review-boss.settings');
  if (raw === null) throw new Error('no settings cached');
  return JSON.parse(raw);
}

// A fake settings API with the server's validation of roots, plus a repo list that follows the roots.
function stubApi(initial: Partial<Saved> = {}, sessions: object[] = []) {
  let saved: Saved = {
    theme: 'navy',
    fontScale: 1,
    roots: ['/home/me/develops'],
    scanDepth: 3,
    ...initial,
  };
  const puts: object[] = [];
  let gets = 0;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${url}`;
    if (route === 'GET /api/settings') {
      gets += 1;
      return Response.json(saved);
    }
    if (route === 'PUT /api/settings') {
      const patch = parseApiJson<Partial<Saved>>(sentBody(init));
      puts.push(patch);
      const bad = (patch.roots ?? []).find((r) => !r.startsWith('/'));
      if (bad !== undefined)
        return Response.json(
          { field: 'roots', error: `${bad} must be an absolute path` },
          { status: 400 },
        );
      saved = { ...saved, ...patch };
      return Response.json(saved);
    }
    if (route === 'GET /api/repos') {
      return Response.json(
        saved.roots.map((r) => ({
          path: `${r}/app`,
          name: `${r.split('/').pop()}-app`,
          lastOpened: null,
        })),
      );
    }
    if (route === 'GET /api/sessions') return Response.json(sessions);
    if (route.startsWith('GET /api/prs')) return Response.json([]);
    if (route === 'POST /api/repos/open') return Response.json({ ok: true });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { puts, settingsGets: () => gets };
}

// An open PR session whose workspace is fine.
const prSession = {
  id: 1,
  repo: '/home/me/develops/app',
  prNumber: 7,
  title: 'Add discounts',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  worktreePath: '/w',
  status: 'open',
  createdAt: '',
  closedAt: null,
  steps: [],
  error: null,
  worktreeOk: true,
  rebase: null,
  kind: 'pr',
};

async function openSettings() {
  await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
  return screen.getByRole('dialog', { name: 'Settings' });
}

describe('settings', () => {
  it('applies the saved theme and text size from the server, and caches them for the next first paint', async () => {
    stubApi({ theme: 'paper', fontScale: 1.2 });
    render(<App />);

    await waitFor(() => expect(html.dataset['theme']).toBe('paper'));
    expect(scale()).toBe('1.2');
    expect(cached()).toEqual({
      theme: 'paper',
      fontScale: 1.2,
    });
  });

  it('opens from the gear button and closes with Esc, returning focus to the gear', async () => {
    stubApi();
    render(<App />);
    const gear = screen.getByRole('button', { name: 'Settings' });

    await openSettings();
    expect(gear.getAttribute('aria-expanded')).toBe('true');
    await userEvent.keyboard('{Escape}');

    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    expect(document.activeElement).toBe(gear);
  });

  it('is on the PR picker too', async () => {
    stubApi();
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /develops-app/ }));
    expect(await screen.findByRole('heading', { name: 'develops-app' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy();
  });

  it('previews a theme on hover and focus, and saves the one you pick', async () => {
    const { puts } = stubApi();
    render(<App />);
    const dialog = await openSettings();
    const light = within(dialog).getByRole('group', { name: 'Light themes' });
    const dark = within(dialog).getByRole('group', { name: 'Dark themes' });
    expect(within(light).getAllByRole('button')).toHaveLength(6);
    expect(within(dark).getAllByRole('button')).toHaveLength(6);
    const sand = within(light).getByRole('button', { name: 'Sand' });

    fireEvent.mouseEnter(sand);
    expect(html.dataset['theme']).toBe('sand');
    fireEvent.mouseLeave(sand);
    expect(html.dataset['theme']).toBe('navy');
    expect(puts).toEqual([]);

    await userEvent.click(within(dark).getByRole('button', { name: 'Forest' }));
    expect(html.dataset['theme']).toBe('forest');
    expect(within(dark).getByRole('button', { name: 'Forest' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    await waitFor(() => expect(puts).toEqual([{ theme: 'forest' }]));
    expect(cached()).toHaveProperty('theme', 'forest');
  });

  it('steps the text size within bounds and resets it', async () => {
    const { puts } = stubApi({ fontScale: 1.4 });
    render(<App />);
    const dialog = await openSettings();
    const bigger = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Larger text' });
    await waitFor(() => expect(within(dialog).getByText('140%')).toBeTruthy());

    await userEvent.click(bigger);
    expect(scale()).toBe('1.5');
    expect(bigger.disabled).toBe(true);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Smaller text' }));
    expect(scale()).toBe('1.4');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset text size' }));
    expect(scale()).toBe('1');
    await waitFor(() =>
      expect(puts).toEqual([{ fontScale: 1.5 }, { fontScale: 1.4 }, { fontScale: 1 }]),
    );
  });

  it('saves the repo folder and rescans the repo list, or shows why the folder was refused', async () => {
    const { puts } = stubApi();
    render(<App />);
    await screen.findByRole('button', { name: /develops-app/ });
    const dialog = await openSettings();
    const field = within(dialog).getByRole<HTMLTextAreaElement>('textbox', {
      name: 'Repo folders',
    });
    await waitFor(() => expect(field.value).toBe('/home/me/develops'));

    await userEvent.clear(field);
    await userEvent.type(field, 'work');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save folders' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'work must be an absolute path',
    );
    expect(field.getAttribute('aria-invalid')).toBe('true');

    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/work');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save folders' }));

    expect(await screen.findByRole('button', { name: /work-app/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /develops-app/ })).toBeNull();
    expect(puts.at(-1)).toEqual({ roots: ['/home/me/work'], scanDepth: 3 });
    expect(within(dialog).getByRole('status').textContent).toContain('Found 1 repo');
  });

  // Fixed bottom-left, it covered the code view's controls (#36): in a session it sits in the header.
  it('sits in the session header, not over the page, in a session', async () => {
    stubApi({}, [prSession]);
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /^PR #7 Add discounts/ }));

    const header = await screen.findByRole('banner');
    expect(within(header).getByRole('button', { name: 'Settings' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Settings' })).toHaveLength(1);
  });

  // One copy of the settings, held at the top of the app (#34): moving into a session does not
  // fetch them again.
  it('fetches the settings once, however the screen changes', async () => {
    const api = stubApi({}, [prSession]);
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /^PR #7 Add discounts/ }));
    await screen.findByRole('banner');

    expect(api.settingsGets()).toBe(1);
  });
});

// The picker says which folders its list came from, and changes them in place (#36).
describe('picker scan folders', () => {
  const header = async () =>
    (await screen.findByText(/^Scanning |^No repo folders set/)).textContent;
  const picker = () => screen.getByRole('main');

  it('shows the roots as stored and the depth from settings', async () => {
    stubApi({ roots: ['/home/me/develops', '/srv/code'], scanDepth: 4 });
    render(<App />);

    expect(await header()).toBe('Scanning /home/me/develops, /srv/code · depth 4');
    expect(
      within(picker()).getByRole('button', { name: 'Change' }).parentElement?.textContent,
    ).toBe('Scanning /home/me/develops, /srv/code · depth 4 · Change');
  });

  it('says when no repo folders are set, still offering Change', async () => {
    stubApi({ roots: [] });
    render(<App />);

    expect(await header()).toBe('No repo folders set');
    expect(
      within(picker()).getByRole('button', { name: 'Change' }).parentElement?.textContent,
    ).toBe('No repo folders set · Change');
    const empty = (await screen.findByText('No git repos found under these folders.')).closest(
      '.empty-state',
    );
    expect(empty?.textContent).toBe('No git repos found under these folders.');
  });

  it('Change opens the folder form; saving sends the settings, rescans and updates the header', async () => {
    const { puts } = stubApi();
    render(<App />);
    await screen.findByRole('button', { name: /develops-app/ });
    const change = within(picker()).getByRole('button', { name: 'Change' });
    expect(within(picker()).queryByRole('textbox', { name: 'Repo folders' })).toBeNull();

    await userEvent.click(change);
    expect(change.getAttribute('aria-expanded')).toBe('true');
    const field = within(picker()).getByRole<HTMLTextAreaElement>('textbox', {
      name: 'Repo folders',
    });
    expect(field.value).toBe('/home/me/develops');
    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/work');
    await userEvent.clear(
      within(picker()).getByRole('spinbutton', { name: 'Folder depth to search' }),
    );
    await userEvent.type(
      within(picker()).getByRole('spinbutton', { name: 'Folder depth to search' }),
      '2',
    );
    await userEvent.click(within(picker()).getByRole('button', { name: 'Save folders' }));

    expect(await screen.findByRole('button', { name: /work-app/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /develops-app/ })).toBeNull();
    expect(puts.at(-1)).toEqual({ roots: ['/home/me/work'], scanDepth: 2 });
    expect(await header()).toBe('Scanning /home/me/work · depth 2');

    await userEvent.click(change);
    expect(change.getAttribute('aria-expanded')).toBe('false');
    expect(within(picker()).queryByRole('textbox', { name: 'Repo folders' })).toBeNull();
  });

  it('folders saved on the picker show in the Settings popover', async () => {
    stubApi();
    render(<App />);
    await userEvent.click(await within(picker()).findByRole('button', { name: 'Change' }));
    const field = within(picker()).getByRole('textbox', { name: 'Repo folders' });
    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/work');
    await userEvent.click(within(picker()).getByRole('button', { name: 'Save folders' }));
    await screen.findByRole('button', { name: /work-app/ });

    const dialog = await openSettings();
    expect(
      within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: 'Repo folders' }).value,
    ).toBe('/home/me/work');
  });

  it('folders saved in the Settings popover show in the picker header', async () => {
    stubApi();
    render(<App />);
    await screen.findByRole('button', { name: /develops-app/ });
    const dialog = await openSettings();
    const field = within(dialog).getByRole('textbox', { name: 'Repo folders' });
    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/work');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save folders' }));
    await screen.findByRole('button', { name: /work-app/ });

    expect(await header()).toBe('Scanning /home/me/work · depth 3');
  });

  // Both folder forms open at once: each form's heading and help text are its own (ids unique).
  it('keeps the picker form and the popover form apart when both are open', async () => {
    stubApi();
    render(<App />);
    await userEvent.click(await within(picker()).findByRole('button', { name: 'Change' }));
    const dialog = await openSettings();

    for (const form of [picker(), dialog]) {
      const section = within(form).getByRole('region', { name: 'Repos' });
      const field = within(form).getByRole('textbox', { name: 'Repo folders' });
      // Every element the reference could resolve to, so a duplicate id shows up.
      const targets = (el: Element, attr: string) =>
        [...document.querySelectorAll('[id]')].filter((x) => x.id === el.getAttribute(attr));
      expect(targets(section, 'aria-labelledby')).toEqual([within(section).getByRole('heading')]);
      expect(targets(field, 'aria-describedby')).toEqual([
        within(section).getByText(/^Absolute paths, one per line/),
      ]);
    }
  });
});
