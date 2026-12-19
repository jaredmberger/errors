import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import verificationRecovery from '../src/verification-recovery.js';
import legacy from '../src/entry-v1.20.js';

test('v1.20 is only a compatibility shim',async()=>{
  const source=await readFile(new URL('../src/entry-v1.20.js',import.meta.url),'utf8');
  assert.match(source,/export \{ default \} from '\.\/verification-recovery\.js'/);
  assert.ok(source.split('\n').length < 6);
});

test('legacy v1.20 shim exports the verification recovery worker',()=>{
  assert.equal(legacy,verificationRecovery);
});

test('verification recovery module preserves bounded recovery policy',async()=>{
  const source=await readFile(new URL('../src/verification-recovery.js',import.meta.url),'utf8');
  assert.match(source,/verify-gate:/);
  assert.match(source,/VERIFY_COOLDOWN_MS = 5 \* 60 \* 1000/);
  assert.match(source,/MAX_PER_PASS = 12/);
  assert.match(source,/verify-assisted-recovery/);
  assert.match(source,/public-site-infrastructure-failure/);
  assert.match(source,/client-/);
  assert.match(source,/browserHealthConfirmed/);
});

test('runtime layer imports named verification recovery module directly',async()=>{
  const source=await readFile(new URL('../src/entry-v1.21.js',import.meta.url),'utf8');
  assert.match(source,/import base from '\.\/verification-recovery\.js'/);
  assert.doesNotMatch(source,/entry-v1\.20\.js/);
});

test('verification scans run once per 15 minutes without slowing the minute watchdog', async () => {
  const { default: watchdog } = await import('../src/public-site-watchdog.js');
  const original = watchdog.scheduled;
  let watchdogCalls = 0;
  let scans = 0;
  watchdog.scheduled = () => { watchdogCalls++; };
  const env = {
    VERIFY_WRITE_KEY: 'test-only',
    CURATOR_ERROR_RECORDS: {
      async list() { scans++; return { keys: [], list_complete: true }; }
    }
  };
  try {
    for (let minute = 0; minute < 60; minute++) {
      const waits = [];
      await verificationRecovery.scheduled(
        { cron: '* * * * *', scheduledTime: Date.UTC(2026, 11, 19, 0, minute) },
        env, { waitUntil(promise) { waits.push(promise); } }
      );
      await Promise.all(waits);
    }
    assert.equal(watchdogCalls, 60);
    assert.equal(scans, 4);
  } finally {
    watchdog.scheduled = original;
  }
});

test('a scheduled recovery pass still requires independent verification before recovering an incident', async () => {
  const { default: watchdog } = await import('../src/public-site-watchdog.js');
  const originalScheduled = watchdog.scheduled;
  const originalFetch = globalThis.fetch;
  watchdog.scheduled = () => {};
  const key = 'incident:infra';
  const incident = { id:'infra', fingerprint:'infra', source:'Ocean Liner Curator',
    status:'active', type:'public-site-infrastructure-failure', context:{url:'https://oceanliners.net/example'} };
  const values = new Map([[key,incident]]);
  const env = { VERIFY_WRITE_KEY:'test-only', CURATOR_ERROR_RECORDS:{
    async list(){return {keys:[{name:key}],list_complete:true};},
    async get(name){return values.get(name) || null;},
    async put(name,raw){values.set(name,JSON.parse(raw));}
  }};
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      verification:{verdict:'confirmed',id:'verification-1',checkedAt:new Date().toISOString()}
    }),{status:200});
    const waits=[];
    await verificationRecovery.scheduled({cron:'* * * * *',scheduledTime:Date.UTC(2026,11,19,0,15)},env,
      {waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
    assert.equal(values.get(key).status,'recovered');
    assert.equal(values.get(key).context.verificationId,'verification-1');
    assert.ok([...values].some(([name,value])=>name.startsWith('event:')&&value.kind==='verify-assisted-recovery'));
  } finally {
    watchdog.scheduled=originalScheduled;
    globalThis.fetch=originalFetch;
  }
});
