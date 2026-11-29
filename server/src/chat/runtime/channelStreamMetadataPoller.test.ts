import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelStreamMetadataPoller } from './channelStreamMetadataPoller.js';
import type { TwitchChannelStreamMetadataSnapshot } from '../streamMetadata.js';

const snapshot:TwitchChannelStreamMetadataSnapshot={
  broadcasterId:'broadcaster-1',streamStatus:'offline',streamId:null,streamType:null,
  streamTitle:null,streamCategoryId:null,streamCategoryName:null,streamLanguage:null,
  streamStartedAt:null,viewerCount:null,streamTags:[],channelTitle:'Channel',
  channelCategoryId:'509658',channelCategoryName:'Just Chatting',broadcasterLanguage:'ru',
  channelTags:[],contentClassificationLabels:[],observedAt:new Date().toISOString(),
};
async function waitFor(predicate:()=>boolean):Promise<void>{
  const deadline=Date.now()+2_000;
  while(!predicate()){
    if(Date.now()>deadline)throw new Error('Timed out waiting for poller state');
    await new Promise(resolve=>setTimeout(resolve,5));
  }
}

test('poller executes an immediate snapshot and exposes safe health state',async()=>{
  let fetchCalls=0,saveCalls=0;
  const poller=new ChannelStreamMetadataPoller({
    intervalMs:300_000,
    fetchSnapshot:async()=>{fetchCalls++;return snapshot;},
    saveSnapshot:async()=>{saveCalls++;},
  });
  poller.start();
  await poller.pollOnce();
  const state=poller.getSnapshot();
  assert.equal(fetchCalls,1); assert.equal(saveCalls,1);
  assert.equal(state.started,true); assert.equal(state.inFlight,false);
  assert.equal(state.pollsSucceeded,1); assert.ok(state.lastAttemptAt);
  assert.ok(state.lastSuccessAt); assert.equal(state.lastErrorCode,null);
  await poller.stop(); assert.equal(poller.getSnapshot().started,false);
});

test('poller records a safe error and recovers on the next bounded attempt',async()=>{
  let calls=0; const errors:string[]=[];
  const poller=new ChannelStreamMetadataPoller({
    intervalMs:300_000,
    fetchSnapshot:async()=>{
      calls++;
      if(calls===1)throw Object.assign(new Error('provider body must not leak'),{code:'rate_limited'});
      return snapshot;
    },
    saveSnapshot:async()=>undefined,
    onError:code=>{errors.push(code);},
  });
  poller.start();
  await poller.pollOnce();
  assert.equal(poller.getSnapshot().lastErrorCode,'rate_limited');
  assert.deepEqual(errors,['rate_limited']);
  await poller.pollOnce();
  assert.equal(calls,2); assert.equal(poller.getSnapshot().pollsSucceeded,1);
  assert.equal(poller.getSnapshot().lastErrorCode,null);
  await poller.stop();
});

test('poller never overlaps requests and stop aborts and awaits an in-flight poll',async()=>{
  let calls=0; let requestSignal:AbortSignal|undefined; let abortObserved=false;
  const poller=new ChannelStreamMetadataPoller({
    intervalMs:300_000,
    fetchSnapshot:signal=>{
      calls++; requestSignal=signal;
      return new Promise<TwitchChannelStreamMetadataSnapshot>((_resolve,reject)=>{
        signal.addEventListener('abort',()=>{abortObserved=true;reject(new Error('aborted'));},{once:true});
      });
    },
    saveSnapshot:async()=>{assert.fail('aborted poll must not save a snapshot');},
  });
  poller.start();
  await waitFor(()=>requestSignal!==undefined);
  const duplicate=poller.pollOnce();
  assert.equal(calls,1);
  const stop=poller.stop();
  await Promise.all([duplicate,stop]);
  assert.equal(abortObserved,true);
  assert.equal(poller.getSnapshot().started,false);
  assert.equal(poller.getSnapshot().lastErrorCode,null);
});

test('poller validates interval bounds',()=>{
  assert.throws(()=>new ChannelStreamMetadataPoller({
    intervalMs:1_000,fetchSnapshot:async()=>snapshot,saveSnapshot:async()=>undefined,
  }),/Invalid channel stream metadata poller configuration/);
});


test('refreshNow waits for an in-flight poll then performs a new non-overlapping reconciliation',async()=>{
  let calls=0,active=0,maxActive=0,saveCalls=0;
  let releaseFirst!: (value:TwitchChannelStreamMetadataSnapshot)=>void;
  const poller=new ChannelStreamMetadataPoller({
    intervalMs:300_000,
    fetchSnapshot:async()=>{
      calls++;
      active++;
      maxActive=Math.max(maxActive,active);
      try {
        if(calls===1) {
          return await new Promise<TwitchChannelStreamMetadataSnapshot>(resolve=>{releaseFirst=resolve;});
        }
        return snapshot;
      } finally {
        active--;
      }
    },
    saveSnapshot:async()=>{saveCalls++;},
  });
  poller.start();
  await waitFor(()=>calls===1);
  const forcedRefresh=poller.refreshNow();
  assert.equal(calls,1);
  releaseFirst(snapshot);
  await forcedRefresh;
  assert.equal(calls,2);
  assert.equal(saveCalls,2);
  assert.equal(maxActive,1);
  assert.equal(poller.getSnapshot().pollsSucceeded,2);
  await poller.stop();
});
