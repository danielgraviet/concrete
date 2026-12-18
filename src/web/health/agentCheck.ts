/** Explicit, signed-in check. Never return note paths, bodies or raw server errors to the public status UI. */
export async function checkAgentTools(base: string, token: string, signal: AbortSignal): Promise<string> {
  let id = 0;
  let step = 'Connect';
  async function rpc(method: string, params: object, notification = false) {
    const res = await fetch(new URL('/mcp', base), {
      method: 'POST', signal, redirect: 'error', cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: ++id }), method, params }),
    });
    if (!res.ok) throw new Error();
    if (notification) return;
    const reply = await res.json() as {
      id: number; error?: unknown;
      result?: { isError?: boolean; structuredContent?: {
        notes?: Array<{ path: string }>; body?: string; stats?: unknown; gaps?: unknown[];
      } };
    };
    if (reply.error || reply.result?.isError || !reply.result || reply.id !== id) throw new Error();
    return reply.result;
  }
  async function tool(name: string, args: object) {
    step = name;
    const result = await rpc('tools/call', { name, arguments: args });
    if (!result?.structuredContent) throw new Error();
    return result.structuredContent;
  }
  try {
    await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'concrete-health', version: '1' } });
    await rpc('notifications/initialized', {}, true);
    const overview = await tool('get_vault_overview', { limit: 1 });
    if (!Array.isArray(overview.notes)) throw new Error();
    const path = overview.notes[0]?.path;
    if (path && typeof (await tool('read_note', { path })).body !== 'string') throw new Error();
    const brief = await tool('get_learning_brief', { refresh: true, limit: 1 });
    if (!brief.stats) throw new Error();
    const gaps = await tool('find_knowledge_gaps', { limit: 1 });
    if (!Array.isArray(gaps.gaps)) throw new Error();
    return path ? 'Passed · note read, learning brief and gaps' : 'Brief and gaps passed · no notes to read';
  } catch {
    throw new Error(`${step} failed. Check your session and retry.`);
  }
}
