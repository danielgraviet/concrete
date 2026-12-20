import { useEffect, useState } from 'react';
import { Button, Card, Flex, Heading, Text } from '@radix-ui/themes';
import type { CloudUser } from '../backend/cloud/AuthProvider';
import type { WebSession } from '../backend/web/session';
import { authorizationRequest, permissions, type Consent } from './agentAuthorization';

export default function AgentConsent({ session }: { session: WebSession }) {
  const [request] = useState(() => {
    if (window.self !== window.top || session.mode !== 'firebase') return null;
    try {
      return authorizationRequest(import.meta.env.VITE_NOTES_API_URL ?? '', window.location.hash);
    } catch { return null; }
  });
  const [info, setInfo] = useState<Consent>();
  const [user, setUser] = useState<CloudUser | null>();
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!request) return;
    const abort = new AbortController();
    const stop = session.auth.onChange(setUser);
    void request.review(abort.signal).then(setInfo).catch(() => {
      if (!abort.signal.aborted) setInvalid(true);
    });
    return () => { stop(); abort.abort(); };
  }, [request, session]);

  async function act(choice: 'approve' | 'deny' | 'login') {
    if (!request || !info || busy) return;
    setBusy(true);
    setError('');
    try {
      if (choice === 'login') await session.auth.signInWithGoogle();
      else window.location.replace(await request.decide(session.auth, user ?? null, choice === 'approve'));
    } catch {
      setError('Couldn’t complete the request. Try again or reconnect from your agent.');
    } finally { setBusy(false); }
  }

  return (
    <main style={{ maxWidth: 490, margin: '0 auto', padding: '8vh 16px', overflowWrap: 'anywhere' }}>
      <Card size="3">
        <Flex direction="column" gap="4">
          <Text color="gray" size="2">Concrete · Agent access</Text>
          {!request || invalid ? <Text role="alert">Unable to verify this connection. Start again from your agent.</Text>
            : !info || user === undefined ? <Text role="status">Checking connection…</Text> : <>
              <Heading size="5">Connect <bdi>{info.clientName}</bdi>?</Heading>
              <Text size="2">This app provided its own name. Only continue if you recognize the destination.</Text>
              <Text weight="medium">{request.destination}</Text>
              {user && <Text size="2">Signed in as {user.email ?? user.uid}</Text>}
              <ul style={{ margin: 0, paddingLeft: 20 }}>
                {info.scopes.map(scope => <li key={scope}>{permissions[scope]}</li>)}
              </ul>
              {error && <Text color="red" role="alert">{error}</Text>}
              <Flex gap="2" wrap="wrap">
                <Button variant="soft" color="gray" disabled={busy} onClick={() => act('deny')}>Deny</Button>
                <Button disabled={busy} onClick={() => act(user ? 'approve' : 'login')}>
                  {user ? 'Allow access' : 'Sign in with Google'}
                </Button>
              </Flex>
            </>}
        </Flex>
      </Card>
    </main>
  );
}
