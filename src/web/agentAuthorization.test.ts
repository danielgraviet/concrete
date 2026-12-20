import { afterEach, expect, it, vi } from 'vitest';
import { FakeAuthProvider } from '../backend/cloud/AuthProvider';
import { authorizationRequest } from './agentAuthorization';
import { checkAgentTools } from './health/agentCheck';

const base = 'https://notes.example';
const callback = 'https://agent.example/return';
const fragment = '#redirect_uri=' + encodeURIComponent(callback) + '&client_id=demo&scope=read';
afterEach(() => { vi.unstubAllGlobals(); });

it('rejects duplicate parameters and unsafe callback destinations', () => {
  expect(() => authorizationRequest(base, fragment + '&scope=write')).toThrow();
  expect(() => authorizationRequest(base, '#redirect_uri=javascript:alert(1)')).toThrow();
  expect(() => authorizationRequest(base, '#redirect_uri=https://other@example.com/')).toThrow();
});

it('sends approval only to the configured endpoint and never puts credentials in the callback', async () => {
  const auth = new FakeAuthProvider();
  const user = await auth.signInWithGoogle();
  const mock = vi.fn().mockResolvedValueOnce(Response.json({ scopes: ['read'], redirectUri: callback, clientName: 'CLI' }))
    .mockResolvedValueOnce(Response.json({ redirect_uri: callback + '?code=ok' }));
  vi.stubGlobal('fetch', mock);
  const request = authorizationRequest(base, fragment + '&id_token=ignored&decision=deny');
  expect((await request.review(new AbortController().signal)).clientName).toBe('CLI');
  expect(await request.decide(auth, user, true)).toBe(callback + '?code=ok');
  const [url, init] = mock.mock.calls[1];
  expect(url.href).toBe(base + '/oauth/authorize');
  expect(init.headers.authorization).toBe('Bearer ' + await auth.getIdToken());
  expect(init.body.has('id_token')).toBe(false);
  expect(init.body.get('decision')).toBe('approve');
  await auth.signOut();
  await expect(request.decide(auth, user, true)).rejects.toThrow();
  expect(mock).toHaveBeenCalledTimes(2);
});

it('denies without credentials and refuses a changed callback origin', async () => {
  const mock = vi.fn().mockResolvedValue(Response.json({ redirect_uri: 'https://other.example/return' }));
  vi.stubGlobal('fetch', mock);
  await expect(authorizationRequest(base, fragment).decide(new FakeAuthProvider(), null, false)).rejects.toThrow();
  expect(mock.mock.calls[0][1].headers).not.toHaveProperty('authorization');
});

it.each([{ error: { code: -32603 } }, { result: { isError: true } }])('detects MCP failures within HTTP 200', async failure => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ id: 1, result: {} }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ id: 2, ...failure })));
  await expect(checkAgentTools(base, 'test', new AbortController().signal)).rejects.toThrow('get_vault_overview failed');
});
