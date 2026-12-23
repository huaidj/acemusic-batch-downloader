import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../src/auto-download-claims.js', import.meta.url), 'utf8');
const NEW = 'aceAutoNew';
const ASSETS = 'aceAutoDownloadAssetsV1';
const SETTINGS = 'aceSettings';
const song = (taskId, createdAt, fingerprint = '|[]') => ({ taskId, createdAt, fingerprint });
const stem = (taskId, trackId, fingerprint = 'revision-a') => ({ taskId, kind: 'stems', trackId, fingerprint });
const notation = (taskId, kind = 'midi') => ({ taskId, kind });
const blueprints = (items, assets = []) => ({ type: 'ACE_AUTO_DOWNLOAD_CLAIM', mode: 'new', items, assets });
const stems = (assets) => ({ type: 'ACE_AUTO_DOWNLOAD_CLAIM', mode: 'stems', assets });
const enable = { type: 'ACE_AUTO_DOWNLOAD_ENABLE' };

function harness(initial = {}) {
  const context = vm.createContext({});
  vm.runInContext(source, context);
  const create = vm.runInContext('AceAutoDownloadClaims.create', context);
  const stored = structuredClone({ [SETTINGS]: { options: { autoNew: true, autoStems: true } }, ...initial });
  let quotaExceeded = false;
  const storage = {
    get: async (keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(stored, key)).map((key) => [key, structuredClone(stored[key])])),
    set: async (values) => {
      if (quotaExceeded) throw new Error('QUOTA_BYTES quota exceeded');
      const clone = structuredClone(values);
      await new Promise((resolve) => setImmediate(resolve));
      Object.assign(stored, clone);
    },
  };
  const startWorker = () => {
    const dispatch = create(storage, () => 10_000);
    return async (request) => JSON.parse(JSON.stringify(await dispatch(request)));
  };
  return { stored, startWorker, dispatch: startWorker(), setQuotaExceeded(value) { quotaExceeded = value; } };
}

test('a saturated legacy receipt list retains every song and excludes unknown old completions', async () => {
  const done = Object.fromEntries(Array.from({ length: 500 }, (_, id) => [
    'song-' + id, { at: 2000 + id, stems: '|[]' },
  ]));
  const h = harness({ [NEW]: { since: 1000, done } });
  const boot = await h.dispatch(enable);
  assert.equal(boot.ok, true);
  assert.equal(boot.initialized, false);
  assert.equal(h.stored[NEW].legacyBlockThrough, 2499);
  assert.equal(h.stored[NEW].since, 1000);

  const submitted = await h.dispatch(blueprints([
    song('song-0', 1300),
    song('possible-eviction', 2400),
    song('actually-new', 2500),
    song('song-1', 1500, 'revision-2'),
  ]));
  assert.deepEqual(submitted.claimed, ['actually-new', 'song-1']);
  assert.equal(Object.keys(h.stored[NEW].done).length, 501);
  assert.deepEqual(h.stored[NEW].done['song-0'], done['song-0']);
  const restarted = h.startWorker();
  assert.deepEqual((await restarted(blueprints([song('song-1', 1500), song('actually-new', 2500)]))).claimed, []);
});

test('a count-only legacy fingerprint is baselined before a later distinguishable revision', async () => {
  const task = 'old-count-receipt';
  const h = harness({ [NEW]: { since: 1000, done: { [task]: { at: 1300, stems: '2:3' } } } });
  const oldSnapshot = song(task, 1200, 'known-snapshot-a');
  const prior = await h.dispatch(blueprints([oldSnapshot], [notation(task)]));
  assert.deepEqual(prior.claimed, []);
  assert.deepEqual(prior.assetIndexes, []);
  assert.deepEqual(h.stored[NEW].done[task], { at: 1300, stems: 'known-snapshot-a', previous: ['2:3'] });
  const revision = await h.dispatch(blueprints([song(task, 1200, 'new-snapshot-b')]));
  assert.deepEqual(revision.claimed, [task]);
  assert.deepEqual((await h.startWorker()(blueprints([oldSnapshot]))).claimed, []);
});

test('two tabs and a different automatic mode cannot claim the same stem or paid notation', async () => {
  const h = harness({ [NEW]: { since: 1000, done: {} } });
  const task = 'song-one';
  const assets = [stem(task, 'drum'), notation(task)];
  const [first, duplicateSong, duplicateAssets] = await Promise.all([
    h.dispatch(blueprints([song(task, 1100)], assets)),
    h.dispatch(blueprints([song(task, 1100)], assets)),
    h.dispatch(stems(assets)),
  ]);
  assert.deepEqual(first.claimed, [task]);
  assert.deepEqual(first.assetIndexes, [0, 1]);
  assert.deepEqual(duplicateSong.claimed, []);
  assert.deepEqual(duplicateSong.assetIndexes, []);
  assert.deepEqual(duplicateAssets.assetIndexes, []);

  const restarted = h.startWorker();
  const revised = await restarted(stems([stem(task, 'drum', 'revision-b'), notation(task)]));
  assert.deepEqual(revised.assetIndexes, [0]);
  assert.deepEqual(revised.revisedAssetIndexes, [0]);
  assert.deepEqual((await restarted(stems(assets))).assetIndexes, []);
  assert.deepEqual((await restarted(stems([stem(task, 'bass', 'revision-c'), notation(task, 'musicxml')]))).assetIndexes, [0, 1]);
});

test('an existing-song job can win first and a later new-song job cannot repeat its assets', async () => {
  const h = harness({ [NEW]: { since: 1000, done: {} } });
  const assets = [stem('song-one', 'drum'), notation('song-one')];
  assert.deepEqual((await h.dispatch(stems(assets))).assetIndexes, [0, 1]);
  const later = await h.dispatch(blueprints([song('song-one', 1500)], assets));
  assert.deepEqual(later.claimed, ['song-one']);
  assert.deepEqual(later.assetIndexes, []);
});

test('a legacy observed stem revision can preserve its old file on the first new claim', async () => {
  const h = harness();
  const next = { ...stem('old-song', 'drum', 'new-version'), revisesExisting: true };
  const response = await h.dispatch(stems([next]));
  assert.deepEqual(response.assetIndexes, [0]);
  assert.deepEqual(response.revisedAssetIndexes, [0]);
  assert.deepEqual((await h.startWorker()(stems([next]))).assetIndexes, []);
});

test('a failed combined commit neither grants a download nor consumes song or asset work', async () => {
  const h = harness({ [NEW]: { since: 1000, done: {} } });
  const request = blueprints([song('song-one', 1500)], [stem('song-one', 'vocal'), notation('song-one')]);
  h.setQuotaExceeded(true);
  assert.equal((await h.dispatch(request)).ok, false);
  assert.deepEqual(h.stored[NEW], { since: 1000, done: {} });
  assert.equal(Object.hasOwn(h.stored, ASSETS), false);
  h.setQuotaExceeded(false);
  const recovered = await h.dispatch(request);
  assert.deepEqual(recovered.claimed, ['song-one']);
  assert.deepEqual(recovered.assetIndexes, [0, 1]);
});

test('disabled settings and malformed historical receipts fail without claiming automatic work', async () => {
  const task = 'song-one';
  const assets = [stem(task, 'lead'), notation(task)];
  const disabled = harness({
    [NEW]: { since: 1000, done: {} }, [SETTINGS]: { options: { autoNew: false, autoStems: false } },
  });
  assert.deepEqual((await disabled.dispatch(blueprints([song(task, 1100)], assets))).claimed, []);
  assert.deepEqual((await disabled.dispatch(stems(assets))).assetIndexes, []);

  for (const prior of [null, { since: 1000, done: { [task]: { at: 1010, stems: null } } }]) {
    const ambiguous = harness({ [NEW]: prior });
    assert.equal((await ambiguous.dispatch(blueprints([song(task, 1100)], assets))).ok, false);
    assert.deepEqual(ambiguous.stored[NEW], prior);
    assert.equal(Object.hasOwn(ambiguous.stored, ASSETS), false);
  }
});

test('a rate-limited poll continues reading the accepted notation job without a second POST', async () => {
  const content = fs.readFileSync(new URL('../../src/content.js', import.meta.url), 'utf8');
  const implementation = content.slice(content.indexOf('  async function createApiFile'), content.indexOf('  /** MP3 / WAV：'));
  const requests = [];
  const responses = [
    { status: 202 },
    { status: 429, data: { error: { code: 'rate_limited' } } },
    { status: 200, ok: true, data: { url: '/notation.midi' } },
  ];
  const context = vm.createContext({
    URL, location: { origin: 'https://example.invalid' },
    S: { songs: [{ task_id: 'song-one' }], options: { autoNewScores: true } },
    P: { notationRequested: () => true }, DL: { record() {} },
    checkDownloadConnection: async () => {}, assertJobActive() {}, waitForJob: async () => {},
    readDownloadJson: async (response) => response.data, siteErrorDetail: () => 'fixture',
    flash() {}, setJobWaitReason() {}, TEST_MODE: true,
    fetchDownloadApi: async (url, options) => {
      requests.push({ url, method: options.method || 'GET' });
      return responses.shift();
    },
  });
  vm.runInContext(implementation, context);
  const createFile = vm.runInContext('createApiFile', context);
  assert.equal(await createFile('song-one', 'full', { auto: true }), 'https://example.invalid/notation.midi');
  assert.deepEqual(requests, [
    { method: 'POST', url: '/api/songs/song-one/download' },
    { method: 'GET', url: '/api/songs/song-one/download?kind=full' },
    { method: 'GET', url: '/api/songs/song-one/download?kind=full' },
  ]);
});
