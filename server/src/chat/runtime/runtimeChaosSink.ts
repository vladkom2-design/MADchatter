import { createServer } from 'node:http';

interface ChaosSendEvent {
  id: string;
  scenarioId: string;
  botUserId: string;
  message: string;
  receivedAt: string;
}

const token = process.env.CHAOS_SINK_TOKEN ?? '';
const port = Number(process.env.CHAOS_SINK_PORT ?? '8099');
const events: ChaosSendEvent[] = [];
const MAX_EVENTS = 10_000;

function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJson(req: import('node:http').IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 16_384) throw new Error('request_too_large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && (url.pathname === '/health/live' || url.pathname === '/health/ready')) {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.headers.authorization !== 'Bearer ' + token || !token) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/snapshot') {
    const scenarioId = url.searchParams.get('scenarioId');
    const selected = scenarioId ? events.filter((event) => event.scenarioId === scenarioId) : events;
    sendJson(res, 200, { count: selected.length, events: selected });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/send') {
    try {
      const body = await readJson(req) as {
        scenarioId?: unknown;
        botUserId?: unknown;
        message?: unknown;
        holdMs?: unknown;
      };
      if (typeof body.scenarioId !== 'string' || typeof body.botUserId !== 'string' ||
          typeof body.message !== 'string' || body.message.length < 1 || body.message.length > 500) {
        sendJson(res, 400, { error: 'invalid_message' });
        return;
      }
      const event: ChaosSendEvent = {
        id: 'chaos-message-' + (events.length + 1),
        scenarioId: body.scenarioId,
        botUserId: body.botUserId,
        message: body.message,
        receivedAt: new Date().toISOString(),
      };
      if (events.length >= MAX_EVENTS) {
        sendJson(res, 503, { error: 'sink_capacity_reached' });
        return;
      }
      events.push(event);

      const holdMs = typeof body.holdMs === 'number' && Number.isSafeInteger(body.holdMs)
        ? Math.max(0, Math.min(body.holdMs, 120_000))
        : 0;
      const timer = setTimeout(() => {
        if (!res.destroyed) sendJson(res, 200, { messageId: event.id });
      }, holdMs);
      res.on('close', () => {
        // Keep the accepted event in the journal even when the sender is killed,
        // but do not retain a timer after the network client disappears.
        if (!res.writableEnded) clearTimeout(timer);
      });
    } catch {
      sendJson(res, 400, { error: 'invalid_request' });
    }
    return;
  }
  sendJson(res, 404, { error: 'not_found' });
});

server.listen(port, '0.0.0.0', () => {
  process.stdout.write(JSON.stringify({ status: 'ready', port }) + '\n');
});
server.on('error', (error) => {
  process.stderr.write(JSON.stringify({ errorCode: 'server_start_failed', message: error.message }) + '\n');
  process.exitCode = 1;
});
