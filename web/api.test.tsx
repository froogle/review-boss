import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, del, getJson, patchJson } from './api';

afterEach(() => vi.unstubAllGlobals());

const stub = (res: Response) => {
  const fetchMock = vi.fn(async () => res);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

describe('api client', () => {
  it('throws the server’s error message, with its error body', async () => {
    stub(Response.json({ error: 'No such session', field: 'roots' }, { status: 404 }));
    const e = await getJson('/api/x').catch((error: unknown) => error);
    expect(e).toBeInstanceOf(ApiError);
    if (!(e instanceof ApiError)) throw new Error('expected an ApiError');
    expect(e.message).toBe('No such session');
    expect(e.status).toBe(404);
    expect(e.data['field']).toBe('roots');
  });

  it('falls back to the status when the error has no JSON body', async () => {
    stub(new Response('boom', { status: 502 }));
    await expect(getJson('/api/x')).rejects.toThrow('Request failed (502)');
  });

  it('sends JSON bodies and reads an empty 204', async () => {
    const fetchMock = stub(Response.json({ id: 1 }));
    expect(await patchJson('/api/x', { body: 'b' })).toEqual({ id: 1 });
    expect(fetchMock).toHaveBeenCalledWith('/api/x', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{"body":"b"}',
    });
    stub(new Response(null, { status: 204 }));
    await expect(del('/api/x')).resolves.toBeUndefined();
  });
});
