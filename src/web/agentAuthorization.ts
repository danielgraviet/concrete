import type { AuthProvider, CloudUser } from '../backend/cloud/AuthProvider';

export const permissions = {
  read: 'Read your notes, study history and learning signals',
  write: 'Create, edit and delete notes and folders',
  signals: 'Add and remove learning signals',
};

export type Consent = { clientName: string; redirectUri: string; scopes: Array<keyof typeof permissions> };

export function authorizationRequest(base: string, fragment: string) {
  const endpoint = new URL('/oauth/authorize', base);
  if (endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(endpoint.hostname)) {
    throw new Error('Use a secure Notes API URL.');
  }
  // Keep the consent view and form submission bound to one immutable request.
  const raw = new URLSearchParams(fragment.slice(1));
  const params = new URLSearchParams();
  for (const key of ['response_type', 'client_id', 'redirect_uri', 'state', 'scope', 'code_challenge', 'code_challenge_method']) {
    if (raw.getAll(key).length > 1) throw new Error('Ambiguous authorization request.');
    if (raw.has(key)) params.set(key, raw.get(key)!);
  }
  const destination = new URL(params.get('redirect_uri') ?? '');
  if (destination.username || destination.password || destination.hash ||
      !(destination.protocol === 'https:' ||
        (destination.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(destination.hostname)))) {
    throw new Error('Invalid callback.');
  }

  const headers = { accept: 'application/json' };
  async function review(signal: AbortSignal): Promise<Consent> {
    const res = await fetch(`${endpoint}?${params}`, { headers, signal, redirect: 'error', cache: 'no-store' });
    if (!res.ok) throw new Error('Invalid authorization request.');
    const data: Consent = await res.json();
    if (data.redirectUri !== params.get('redirect_uri') || !Array.isArray(data.scopes) ||
        !data.scopes.length || !data.scopes.every(scope => Object.prototype.hasOwnProperty.call(permissions, scope))) {
      throw new Error('Unexpected authorization details.');
    }
    return data;
  }

  async function decide(auth: AuthProvider, user: CloudUser | null, approve: boolean) {
    const token = approve && user ? await auth.getIdToken() : null;
    if (approve && (!token || auth.currentUser()?.uid !== user?.uid)) throw new Error('Account changed.');
    const body = new URLSearchParams(params);
    body.set('decision', approve ? 'approve' : 'deny');
    const res = await fetch(endpoint, {
      method: 'POST', redirect: 'error', cache: 'no-store', body,
      headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers,
    });
    if (!res.ok) throw new Error('Authorization failed.');
    const result = await res.json();
    const target = new URL(result.redirect_uri);
    if (target.origin !== destination.origin || target.pathname !== destination.pathname ||
        target.username || target.password || target.hash) throw new Error('Unexpected callback.');
    return target.href;
  }
  return { review, decide, destination: destination.origin };
}
