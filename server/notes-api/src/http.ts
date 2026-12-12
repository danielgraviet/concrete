export type Cors = Record<string, string>;

export function json(status: number, body: unknown, cors: Cors): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...cors },
  });
}

export function textResponse(status: number, body: string, contentType: string, cors: Cors): Response {
  return new Response(body, {
    status,
    headers: { "content-type": contentType, ...cors },
  });
}
