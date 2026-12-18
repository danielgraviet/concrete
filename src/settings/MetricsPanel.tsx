import { useEffect, useState } from 'react';
import { Button, Flex, Heading, Table, Text, TextField } from '@radix-ui/themes';
import { getAiProxyClient } from '../backend/web';
import type { UserMetrics } from '../backend/web/aiProxyClient';

export function useMetricsAccess() {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void getAiProxyClient()?.canViewMetrics(controller.signal).then(value => {
      if (!controller.signal.aborted) setAllowed(value);
    }).catch(() => {});
    return () => controller.abort();
  }, []);
  return allowed;
}

const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 5,
});
const date = (ms: number) => ms ? new Date(ms).toLocaleDateString() : '—';

export function MetricsPanel() {
  const [data, setData] = useState<UserMetrics>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setData(undefined);
    void getAiProxyClient()?.getMetrics(controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [refresh]);

  const users = data?.users ?? [];
  const rows = users.filter(u => [u.name, u.email, u.uid].some(
    value => value?.toLowerCase().includes(query.trim().toLowerCase()),
  )).sort((a, b) => b.requests - a.requests || b.login - a.login);
  return (
    <Flex direction="column" gap="4">
      <Flex justify="between" align="center">
        <Heading size="5">User metrics</Heading>
        <Button variant="soft" onClick={() => setRefresh(n => n + 1)}>Refresh</Button>
      </Flex>
      {failed ? <Text role="alert">Couldn’t load user metrics. Try refreshing.</Text>
        : !data ? <Text role="status">Loading accounts…</Text> : <>
          {data.registered === null && <Text color="amber" size="2">
            Firebase directory unavailable. Only IDs with recorded AI or storage usage are shown.
          </Text>}
          <Text size="2" color="gray">AI usage for {data.period} (UTC) · Concrete proxy only</Text>
          <Flex gap="5" wrap="wrap">
            {[
              [data.registered === null ? 'Recorded IDs' : 'Accounts', data.registered ?? users.length],
              ['AI users', users.filter(u => u.requests > 0).length],
              ['Requests', users.reduce((sum, u) => sum + u.requests, 0)],
              ['Reported spend', dollars.format(users.reduce((sum, u) => sum + u.cost, 0))],
            ].map(([label, value]) => (
              <Flex key={label} direction="column">
                <Text color="gray" size="2">{label}</Text>
                <Text weight="bold" size="5">{value}</Text>
              </Flex>
            ))}
          </Flex>
          <TextField.Root aria-label="Search users" placeholder="Search name, email or UID"
            value={query} onChange={event => setQuery(event.target.value)} />
          <div style={{ overflowX: 'auto' }}>
            <Table.Root size="1" variant="surface">
              <Table.Header><Table.Row>
                {['Account', 'Requests', 'Spend', 'All-time requests', 'Storage (MiB)', 'Joined', 'Last sign-in'].map(label =>
                  <Table.ColumnHeaderCell key={label}>{label}</Table.ColumnHeaderCell>)}
              </Table.Row></Table.Header>
              <Table.Body>{rows.map(u => (
                <Table.Row key={u.uid}>
                  <Table.RowHeaderCell>
                    <Flex direction="column">
                      {u.name && <Text weight="medium">{u.name}</Text>}
                      {u.email}
                      <Text color="gray" size="1">{u.uid}</Text>
                      {u.historical && <Text size="1">Outside current directory</Text>}
                    </Flex>
                  </Table.RowHeaderCell>
                  <Table.Cell>{u.requests}</Table.Cell>
                  <Table.Cell>{dollars.format(u.cost)}</Table.Cell>
                  <Table.Cell>{u.lifetime}</Table.Cell>
                  <Table.Cell>{(u.bytes / 1048576).toFixed(2)}</Table.Cell>
                  <Table.Cell>{date(u.joined)}</Table.Cell>
                  <Table.Cell>{date(u.login)}</Table.Cell>
                </Table.Row>
              ))}</Table.Body>
            </Table.Root>
          </div>
          {!rows.length && <Text color="gray">No matching users.</Text>}
        </>}
    </Flex>
  );
}
