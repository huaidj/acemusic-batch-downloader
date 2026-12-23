// 1.10.7 regression: corrupted auto-download receipts and lost replies must not dispatch twice.
// Adapted from work/ace-kit/repeat.test.mjs (2026-12-22 audit) for test/unit/.
// Never starts Chrome or the extension. Uses the supplied worker logic and a synthetic message channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = name => readFileSync(new URL('../../src/' + name, import.meta.url), 'utf8');
const make = vm.runInNewContext(source('auto-download-claims.js') + '\nAceAutoDownloadClaims.create');
const taskId = 'fixture', trackId = 'drums';
const stem = { kind: 'stems', taskId, trackId, fingerprint: 'rev-a' };
const key = a => JSON.stringify([taskId, a.kind, a.trackId ?? '']);
const ledgerKey = 'aceAutoDownloadAssetsV1';
const score = { kind: 'midi', taskId };
function harness(ledger) {
  let state = { aceSettings: { options: { autoStems: true, autoNew: true } },
    aceAutoNew: { since: 1, done: {} }, [ledgerKey]: structuredClone(ledger) };
  let writes = 0;
  const storage = {
    get: async () => structuredClone(state),
    set: async obj => { writes++; Object.assign(state, structuredClone(obj)); }
  };
  return {
    worker: () => make(storage, () => 1000),
    snapshot: () => structuredClone({state, writes})
  };
}
const stems = { type: 'ACE_AUTO_DOWNLOAD_CLAIM', mode: 'stems', assets: [stem, score] };
for (const [label, value] of [['null', null], ['empty array', []]]) {
  test('reject ' + label + ' stem receipt without granting any asset', async () => {
    const h = harness({[key(stem)]: value});
    const before = h.snapshot();
    const result = await h.worker()(stems);
    assert.equal(result.ok, false, 'corrupt receipt must block dispatch');
    assert.deepEqual(h.snapshot(), before);
  });
}
test('invalid notation receipt rolls back the song and valid sibling stem', async () => {
  const h = harness({[key(score)]: null});
  const before = h.snapshot();
  const result = await h.worker()({...stems, mode: 'new', items: [{taskId, createdAt: 99, fingerprint: 'v1'}]});
  assert.equal(result.ok, false);
  assert.deepEqual(h.snapshot(), before);
});
test('fresh, repeated, revised and restored receipts remain distinct after restart', async () => {
  const h = harness({});
  const dispatch = h.worker();
  const replies = await Promise.all(Array.from({length:16}, () => dispatch(stems)));
  assert.equal(replies.filter(x => x.ok).length, 16);
  assert.equal(replies.flatMap(x => x.assetIndexes).length, 2);
  const revised = await h.worker()({...stems, assets:[{...stem,fingerprint:'rev-b'}, score]});
  assert.deepEqual([...revised.revisedAssetIndexes], [0]);
  assert.deepEqual([...(await h.worker()(stems)).assetIndexes], []);
  assert.equal(h.snapshot().writes, 2);
});

const content = source('content.js');
const start = content.indexOf('  async function attemptDownload(');
const stop = content.indexOf('\n  }', start);
assert(start > 0 && stop > start);
async function lostAck(job, revision) {
  let count = 0;
  const attempt = vm.runInNewContext('(' + content.slice(start, stop+4) + ')', {
    assertJobActive(){}, isContextInvalidated: () => false, waitForJob: async () => {},
    withConnectionTimeout: async p => p,
    sendMessage: async msg => {
      assert.equal(msg.type, 'ACE_DOWNLOAD_FILE');
      // Worker accepted it, but its reply never reached this tab.
      count++;
      if (count === 1) throw new Error('fixture lost reply');
      return { ok: true };
    }
  });
  const result = await attempt('https://fixture.invalid/item', 'demo/test.wav', 1, job, revision);
  return { count, result };
}
test('automatic job never re-sends a file command on lost reply', async () => {
  const { count, result } = await lostAck({auto:true});
  assert.equal(count, 1, 'one worker command per automatic dispatch');
  assert.equal(result.ok, false);
  assert.equal(result.noFallback, true);
});
test('revised stem and explicit overwrite retain no-retry behavior', async () => {
  for (const {count,result} of [await lostAck({auto:true}, 'rev-b'), await lostAck({force:true})]) {
    assert.equal(count, 1);
    assert.equal(result.noFallback, true);
  }
});
test('manual normal request keeps its existing history-assisted retry', async () => {
  const { count, result } = await lostAck({auto:false});
  assert.equal(count, 2);
  assert.equal(result.ok, true);
});
