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
  checkForUpdates: boolean;
  version: string;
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

// A fake settings API with the server's validation of roots, plus a repo list that follows the roots
// unless `repos` answers it.
function stubApi(
  initial: Partial<Saved> = {},
  sessions: object[] = [],
  repos?: (saved: Saved) => Response | Promise<Response>,
) {
  let saved: Saved = {
    theme: 'navy',
    fontScale: 1,
    roots: ['/home/me/develops'],
    scanDepth: 3,
    checkForUpdates: true,
    version: '1.2.3',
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
      if (repos) return repos(saved);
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

  it('shows the running version', async () => {
    stubApi({ version: '0.4.1' });
    render(<App />);
    const dialog = await openSettings();
    expect(await within(dialog).findByText('review-boss v0.4.1')).toBeTruthy();
  });

  it('turns update checks off and saves it', async () => {
    const { puts } = stubApi();
    render(<App />);
    const dialog = await openSettings();
    const box = await within(dialog).findByRole('checkbox', { name: 'Check for updates' });
    expect(box).toHaveProperty('checked', true);

    await userEvent.click(box);

    expect(box).toHaveProperty('checked', false);
    await waitFor(() => expect(puts).toEqual([{ checkForUpdates: false }]));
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
    ).toBe('Scanning /home/me/develops, /srv/code · depth 4 · Change · Refresh');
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

  // #27 story 10: an open picker form follows folders saved elsewhere, so an unedited Save keeps them.
  it('an open picker form takes folders saved in the Settings popover, dropping its old result', async () => {
    const { puts } = stubApi();
    render(<App />);
    await userEvent.click(await within(picker()).findByRole('button', { name: 'Change' }));
    await userEvent.click(within(picker()).getByRole('button', { name: 'Rescan' }));
    await within(picker()).findByText('Found 1 repo');

    const dialog = await openSettings();
    const field = within(dialog).getByRole('textbox', { name: 'Repo folders' });
    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/work');
    const depth = within(dialog).getByRole('spinbutton', { name: 'Folder depth to search' });
    await userEvent.clear(depth);
    await userEvent.type(depth, '2');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save folders' }));
    await within(dialog).findByText('Found 1 repo');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close settings' }));

    expect(
      within(picker()).getByRole<HTMLTextAreaElement>('textbox', { name: 'Repo folders' }).value,
    ).toBe('/home/me/work');
    expect(
      within(picker()).getByRole<HTMLInputElement>('spinbutton', {
        name: 'Folder depth to search',
      }).value,
    ).toBe('2');
    expect(within(picker()).queryByRole('status')).toBeNull();

    await userEvent.click(within(picker()).getByRole('button', { name: 'Save folders' }));
    await within(picker()).findByText('Found 1 repo');
    expect(puts.at(-1)).toEqual({ roots: ['/home/me/work'], scanDepth: 2 });
    expect(await header()).toBe('Scanning /home/me/work · depth 2');
  });

  it('keeps an unsaved picker draft when only the text size changes elsewhere', async () => {
    const { puts } = stubApi();
    render(<App />);
    await userEvent.click(await within(picker()).findByRole('button', { name: 'Change' }));
    const field = within(picker()).getByRole<HTMLTextAreaElement>('textbox', {
      name: 'Repo folders',
    });
    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/draft');

    const dialog = await openSettings();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Larger text' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close settings' }));

    expect(field.value).toBe('/home/me/draft');
  });

  it('a picker Save keeps keyboard focus in its form and shows its result', async () => {
    stubApi();
    render(<App />);
    await userEvent.click(await within(picker()).findByRole('button', { name: 'Change' }));
    const field = within(picker()).getByRole('textbox', { name: 'Repo folders' });
    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/work');
    const save = within(picker()).getByRole('button', { name: 'Save folders' });
    save.focus();
    await userEvent.keyboard('{Enter}');

    expect(await within(picker()).findByText('Found 1 repo')).toBeTruthy();
    expect(await header()).toBe('Scanning /home/me/work · depth 3');
    expect(document.activeElement).toBe(save);
  });

  it('a picker Save shows the folders as saved, not as typed', async () => {
    stubApi();
    render(<App />);
    await userEvent.click(await within(picker()).findByRole('button', { name: 'Change' }));
    const field = within(picker()).getByRole<HTMLTextAreaElement>('textbox', {
      name: 'Repo folders',
    });
    await userEvent.clear(field);
    await userEvent.type(field, '  /home/me/work  ');
    await userEvent.click(within(picker()).getByRole('button', { name: 'Save folders' }));

    await within(picker()).findByText('Found 1 repo');
    expect(field.value).toBe('/home/me/work');
  });
});

describe('picker refresh', () => {
  const repo = (name: string) => ({ path: `/home/me/develops/${name}`, name, lastOpened: null });
  const picker = () => screen.getByRole('main');
  const refresh = () =>
    within(picker()).getByRole<HTMLButtonElement>('button', { name: 'Refresh' });
  const spinning = () => refresh().querySelector('.spinner') !== null;
  const shown = () =>
    within(screen.getByRole('list', { name: 'Repos' }))
      .getAllByRole('button')
      .map((b) => b.querySelector('strong')?.textContent);
  const filterText = () =>
    screen.getByRole<HTMLInputElement>('searchbox', { name: 'Filter repos' }).value;
  // A repo-list response the test answers by hand, so the request stays in flight until then.
  function held() {
    let answer: (res: Response) => void = () => undefined;
    const response = new Promise<Response>((resolve) => (answer = resolve));
    return { response, answer };
  }
  // Answers GET /api/repos from the queue in order; when it is empty, from `fallback`.
  function queued(fallback: () => Response) {
    const queue: Promise<Response>[] = [];
    return { queue, answer: () => queue.shift() ?? fallback() };
  }

  it('sits after Change and fetches the repos again, keeping the old list while it runs', async () => {
    const api = queued(() => Response.json([repo('alpha'), repo('beta')]));
    stubApi({}, [], api.answer);
    render(<App />);
    await within(picker()).findByRole('list', { name: 'Repos' });
    expect(refresh().parentElement?.textContent).toBe(
      'Scanning /home/me/develops · depth 3 · Change · Refresh',
    );
    expect(refresh().getAttribute('aria-disabled')).toBe('false');
    expect(spinning()).toBe(false);

    const next = held();
    api.queue.push(next.response);
    await userEvent.click(refresh());

    expect(shown()).toEqual(['alpha', 'beta']);
    expect(screen.queryByLabelText('Loading repos')).toBeNull();
    expect(spinning()).toBe(true);
    expect(refresh().getAttribute('aria-disabled')).toBe('true');

    next.answer(Response.json([repo('beta'), repo('gamma')]));
    await waitFor(() => expect(shown()).toEqual(['beta', 'gamma']));
    expect(spinning()).toBe(false);
    expect(refresh().getAttribute('aria-disabled')).toBe('false');
  });

  // Not `disabled`: a disabled button drops keyboard focus, so it stays focusable and ignores presses.
  it('keeps keyboard focus on Refresh while it runs and after, ignoring presses in flight', async () => {
    let asked = 0;
    const api = queued(() => Response.json([repo('alpha')]));
    stubApi({}, [], () => {
      asked += 1;
      return api.answer();
    });
    render(<App />);
    await within(picker()).findByRole('list', { name: 'Repos' });
    refresh().focus();

    const next = held();
    api.queue.push(next.response);
    await userEvent.keyboard('{Enter}');
    expect(asked).toBe(2);
    expect(refresh().disabled).toBe(false);
    expect(document.activeElement).toBe(refresh());

    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(asked).toBe(2);
    expect(document.activeElement).toBe(refresh());

    next.answer(Response.json([repo('alpha'), repo('beta')]));
    await waitFor(() => expect(shown()).toEqual(['alpha', 'beta']));
    expect(spinning()).toBe(false);
    expect(document.activeElement).toBe(refresh());

    await userEvent.keyboard('{Enter}');
    expect(asked).toBe(3);
  });

  it('keeps the old list when a Refresh fails, showing the error with Retry, which keeps it too', async () => {
    const api = queued(() => Response.json([repo('alpha')]));
    stubApi({}, [], api.answer);
    render(<App />);
    await within(picker()).findByRole('list', { name: 'Repos' });

    api.queue.push(Promise.resolve(Response.json({ error: 'EACCES' }, { status: 500 })));
    await userEvent.click(refresh());

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not list repos');
    expect(alert.textContent).toContain('EACCES');
    expect(shown()).toEqual(['alpha']);
    await waitFor(() => expect(spinning()).toBe(false));

    const retry = held();
    api.queue.push(retry.response);
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(shown()).toEqual(['alpha']);
    expect(screen.queryByLabelText('Loading repos')).toBeNull();

    retry.answer(Response.json([repo('alpha'), repo('beta')]));
    await waitFor(() => expect(shown()).toEqual(['alpha', 'beta']));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the filter text across a Refresh and across a folder save', async () => {
    let list = [repo('work-api'), repo('play')];
    stubApi({}, [], (saved) =>
      Response.json(
        saved.roots.includes('/home/me/other') ? [repo('work-old'), repo('misc')] : list,
      ),
    );
    render(<App />);
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Filter repos' }), 'wk');
    expect(shown()).toEqual(['work-api']);

    list = [repo('work-api'), repo('work-web'), repo('play')];
    await userEvent.click(refresh());
    await waitFor(() => expect(shown()).toEqual(['work-api', 'work-web']));
    expect(filterText()).toBe('wk');

    await userEvent.click(within(picker()).getByRole('button', { name: 'Change' }));
    const field = within(picker()).getByRole('textbox', { name: 'Repo folders' });
    await userEvent.clear(field);
    await userEvent.type(field, '/home/me/other');
    await userEvent.click(within(picker()).getByRole('button', { name: 'Save folders' }));
    await waitFor(() => expect(shown()).toEqual(['work-old']));
    expect(filterText()).toBe('wk');
  });

  // Folders save from the picker's Change form or from the Settings popover; both go through App.
  type SavePath = 'the picker' | 'Settings';
  async function saveFolders(via: SavePath) {
    let form = picker();
    if (via === 'the picker')
      await userEvent.click(within(form).getByRole('button', { name: 'Change' }));
    else form = await openSettings();
    await userEvent.click(within(form).getByRole('button', { name: 'Save folders' }));
    await within(form).findByText('Found 1 repo');
  }
  const stale = {
    list: () => Response.json([repo('stale')]),
    error: () => Response.json({ error: 'EACCES' }, { status: 500 }),
  };

  it.each([
    ['list', 'the picker'],
    ['error', 'the picker'],
    ['list', 'Settings'],
    ['error', 'Settings'],
  ] as const)(
    'never shows the %s of a Refresh that a folder save in %s overtook',
    async (kind, via) => {
      const api = queued(() => Response.json([repo('fresh')]));
      stubApi({}, [], api.answer);
      render(<App />);
      await within(picker()).findByRole('list', { name: 'Repos' });

      const late = held();
      api.queue.push(late.response);
      await userEvent.click(refresh());
      await saveFolders(via);

      late.answer(stale[kind]());
      await waitFor(() => expect(spinning()).toBe(false));
      await late.response;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(shown()).toEqual(['fresh']);
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  it.each(['the picker', 'Settings'] as const)(
    'clears a failed Refresh error once a folder save in %s lists the repos',
    async (via) => {
      const api = queued(() => Response.json([repo('alpha')]));
      stubApi({}, [], api.answer);
      render(<App />);
      await within(picker()).findByRole('list', { name: 'Repos' });
      api.queue.push(Promise.resolve(stale.error()));
      await userEvent.click(refresh());
      await screen.findByRole('alert');

      await saveFolders(via);

      expect(screen.queryByRole('alert')).toBeNull();
      expect(shown()).toEqual(['alpha']);
    },
  );

  it('is not offered when no repo folders are set', async () => {
    stubApi({ roots: [] });
    render(<App />);

    await screen.findByText('No git repos found under these folders.');
    expect(within(picker()).queryByRole('button', { name: 'Refresh' })).toBeNull();
  });
});
