import assert from 'node:assert/strict';
import test from 'node:test';
import { TwitchHelixStreamMetadataClient, TwitchStreamMetadataError, TWITCH_GET_CHANNEL_INFORMATION_ENDPOINT, TWITCH_GET_STREAMS_ENDPOINT } from './twitchHelixStreamMetadataClient.js';
import type { TwitchFetch } from '../auth/twitchOAuthClient.js';

const broadcasterUserId = '123456789';
const botUserId = '987654321';
function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}
function channelRow(overrides: Record<string, unknown> = {}) {
  return { broadcaster_id: broadcasterUserId, broadcaster_language: 'ru', game_id: '509658',
    game_name: 'Just Chatting', title: 'Channel title', tags: ['channel-tag'],
    content_classification_labels: ['Mature'], ...overrides };
}
function liveStream(overrides: Record<string, unknown> = {}) {
  return { id: 'stream-1', user_id: broadcasterUserId, game_id: '509658',
    game_name: 'Just Chatting', type: 'live', title: 'Live title', viewer_count: 321,
    started_at: '2026-11-29T00:00:00.000Z', language: 'ru', tags: ['one', 'two'], ...overrides };
}
function tokenLifecycle() {
  const calls = { get: 0, refresh: 0 };
  return { calls, service: {
    async getAccessToken() { calls.get += 1; return 'access-1'; },
    async refreshAfterUnauthorized() { calls.refresh += 1; return 'access-2'; },
  }};
}

test('Helix metadata client returns offline channel fallback without inventing a live stream', async () => {
  const lifecycle = tokenLifecycle();
  const calls: Array<{url:URL;authorization:string|null;clientId:string|null}> = [];
  const fetcher:TwitchFetch = async (input,init) => {
    const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    const headers = new Headers(init?.headers);
    calls.push({url,authorization:headers.get('authorization'),clientId:headers.get('client-id')});
    return url.pathname === '/helix/streams' ? response({data:[]}) : response({data:[channelRow()]});
  };
  const snapshot = await new TwitchHelixStreamMetadataClient({clientId:'madchatter-client'},lifecycle.service,fetcher)
    .getSnapshot({botUserId,broadcasterUserId});
  assert.equal(snapshot.streamStatus,'offline');
  assert.equal(snapshot.streamId,null);
  assert.equal(snapshot.streamTitle,null);
  assert.equal(snapshot.viewerCount,null);
  assert.equal(snapshot.channelTitle,'Channel title');
  assert.equal(snapshot.channelCategoryName,'Just Chatting');
  assert.deepEqual(snapshot.channelTags,['channel-tag']);
  assert.deepEqual(snapshot.contentClassificationLabels,['Mature']);
  assert.equal(calls.length,2);
  assert.ok(calls.some(x=>x.url.href===TWITCH_GET_STREAMS_ENDPOINT+'?user_id='+broadcasterUserId));
  assert.ok(calls.some(x=>x.url.href===TWITCH_GET_CHANNEL_INFORMATION_ENDPOINT+'?broadcaster_id='+broadcasterUserId));
  for (const call of calls) { assert.equal(call.authorization,'Bearer access-1'); assert.equal(call.clientId,'madchatter-client'); }
  assert.equal(lifecycle.calls.get,1);
  assert.equal(lifecycle.calls.refresh,0);
});

test('Helix metadata client normalizes a live stream and bounds provider-controlled lists', async () => {
  const lifecycle=tokenLifecycle();
  const fetcher:TwitchFetch=async input=>{
    const url=input instanceof URL?input:new URL(typeof input==='string'?input:input.url);
    return url.pathname==='/helix/streams'
      ? response({data:[liveStream({tags:Array.from({length:30},(_,i)=>'tag-'+i)})]})
      : response({data:[channelRow()]});
  };
  const snapshot=await new TwitchHelixStreamMetadataClient({clientId:'client'},lifecycle.service,fetcher)
    .getSnapshot({botUserId,broadcasterUserId});
  assert.equal(snapshot.streamStatus,'live');
  assert.equal(snapshot.streamId,'stream-1');
  assert.equal(snapshot.streamType,'live');
  assert.equal(snapshot.streamTitle,'Live title');
  assert.equal(snapshot.streamCategoryId,'509658');
  assert.equal(snapshot.streamCategoryName,'Just Chatting');
  assert.equal(snapshot.viewerCount,321);
  assert.equal(snapshot.streamTags.length,20);
  assert.equal(snapshot.streamStartedAt,new Date('2026-11-29T00:00:00.000Z').toISOString());
  assert.equal(lifecycle.calls.get,1);
});

test('Helix metadata client refreshes once after either Helix endpoint returns 401', async () => {
  const lifecycle=tokenLifecycle(); let calls=0;
  const fetcher:TwitchFetch=async(input,init)=>{
    calls++;
    const url=input instanceof URL?input:new URL(typeof input==='string'?input:input.url);
    const auth=new Headers(init?.headers).get('authorization');
    if(url.pathname==='/helix/streams'&&auth==='Bearer access-1') return response({message:'Unauthorized'},401);
    return url.pathname==='/helix/streams'?response({data:[liveStream()]}):response({data:[channelRow()]});
  };
  const snapshot=await new TwitchHelixStreamMetadataClient({clientId:'client'},lifecycle.service,fetcher)
    .getSnapshot({botUserId,broadcasterUserId});
  assert.equal(snapshot.streamStatus,'live');
  assert.equal(calls,4);
  assert.equal(lifecycle.calls.get,1);
  assert.equal(lifecycle.calls.refresh,1);
});

test('Helix metadata client maps rate limits and malformed responses to safe error codes', async()=>{
  const lifecycle=tokenLifecycle();
  const rateLimited=new TwitchHelixStreamMetadataClient({clientId:'client'},lifecycle.service,async input=>{
    const url=input instanceof URL?input:new URL(typeof input==='string'?input:input.url);
    return url.pathname==='/helix/streams'?response({message:'too many requests'},429):response({data:[channelRow()]});
  });
  await assert.rejects(rateLimited.getSnapshot({botUserId,broadcasterUserId}),
    (error:unknown)=>error instanceof TwitchStreamMetadataError&&error.code==='rate_limited'&&error.status===429);
  const malformed=new TwitchHelixStreamMetadataClient({clientId:'client'},lifecycle.service,async()=>response({data:[{broadcaster_id:'wrong-channel'}]}));
  await assert.rejects(malformed.getSnapshot({botUserId,broadcasterUserId}),
    (error:unknown)=>error instanceof TwitchStreamMetadataError&&error.code==='invalid_response');
});

test('Helix metadata client rejects invalid arguments and invalid live stream shapes', async()=>{
  const lifecycle=tokenLifecycle();
  const client=new TwitchHelixStreamMetadataClient({clientId:'client'},lifecycle.service,async input=>{
    const url=input instanceof URL?input:new URL(typeof input==='string'?input:input.url);
    return url.pathname==='/helix/streams'?response({data:[liveStream({viewer_count:-1})]}):response({data:[channelRow()]});
  });
  await assert.rejects(client.getSnapshot({botUserId:'',broadcasterUserId}),
    (error:unknown)=>error instanceof TwitchStreamMetadataError&&error.code==='invalid_argument');
  await assert.rejects(client.getSnapshot({botUserId,broadcasterUserId}),
    (error:unknown)=>error instanceof TwitchStreamMetadataError&&error.code==='invalid_response');
});


test('Helix metadata client rejects mismatched stream identity and maps timeout and abort safely', async () => {
  const lifecycle = tokenLifecycle();
  const mismatchedStream = new TwitchHelixStreamMetadataClient(
    { clientId: 'client' },
    lifecycle.service,
    async (input) => {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
      return url.pathname === '/helix/streams'
        ? response({ data: [liveStream({ user_id: 'wrong-channel' })] })
        : response({ data: [channelRow()] });
    },
  );
  await assert.rejects(
    mismatchedStream.getSnapshot({ botUserId, broadcasterUserId }),
    (error: unknown) => error instanceof TwitchStreamMetadataError && error.code === 'invalid_response',
  );

  const waitingFetcher: TwitchFetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal || signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    // AbortSignal.timeout() is intentionally unref'ed in Node. Keep the
    // test event loop alive until either timeout or caller cancellation fires.
    const keepAlive = setTimeout(() => reject(new Error('test_fetch_timeout')), 30_000);
    signal.addEventListener('abort', () => {
      clearTimeout(keepAlive);
      reject(new Error('aborted'));
    }, { once: true });
  });

  const timeoutClient = new TwitchHelixStreamMetadataClient(
    { clientId: 'client', requestTimeoutMs: 1_000 },
    lifecycle.service,
    waitingFetcher,
  );
  await assert.rejects(
    timeoutClient.getSnapshot({ botUserId, broadcasterUserId }),
    (error: unknown) => error instanceof TwitchStreamMetadataError && error.code === 'request_timeout',
  );

  const abortController = new AbortController();
  const abortClient = new TwitchHelixStreamMetadataClient(
    { clientId: 'client', requestTimeoutMs: 5_000 },
    lifecycle.service,
    waitingFetcher,
  );
  const pending = abortClient.getSnapshot({ botUserId, broadcasterUserId }, abortController.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  abortController.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof TwitchStreamMetadataError && error.code === 'request_aborted',
  );
});
