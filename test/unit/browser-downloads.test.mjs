import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'src/background.js'), 'utf8');
const PLAYER = fs.readFileSync(path.join(ROOT, 'player/public/app.js'), 'utf8');
const ALIAS_HELPERS = PLAYER.slice(PLAYER.indexOf('  function resolveFileAlias('), PLAYER.indexOf('  function applyLibraryFileAliases('));

const INTAKE_QUEUE_KEY = 'aceBrowserIntakeQueueV1';
const INTAKE_AUTO_KEY = 'aceBrowserIntakeAutoV1';
const INTAKE_AUTO_ALARM = 'ace-browser-intake-auto';
const SHARED_URL = 'https://example.invalid/shared.jpg';

function harness({ native, local = new Map(), records = new Map(), clock = { now: 1_800_000 }, alarms = new Map() } = {}) {
  const listeners = {};
  const callbacks = [];
  const timers = new Map();
  const session = new Map();
  const cancelled = [];
  let timerId = 0;
  const event = (key) => ({ addListener: (fn) => { listeners[key] = fn; } });
  const chrome = {
    runtime: { id: 'isolated-test-extension', lastError: null, onMessage: event('message'), onInstalled: event('installed'), onStartup: event('startup'), getManifest: () => ({ version: 'test' }) },
    downloads: {
      onDeterminingFilename: event('filename'), onChanged: event('changed'),
      download: (options, callback) => callbacks.push({ options, callback }),
      cancel: (id) => cancelled.push(id),
      search: (query, callback) => {
        const matching = [...records.values()].filter((record) =>
          (query.id === undefined || record.id === query.id) &&
          (query.url === undefined || record.url === query.url) &&
          (!query.urlRegex || new RegExp(query.urlRegex).test(record.url)) &&
          (!query.finalUrlRegex || new RegExp(query.finalUrlRegex).test(record.finalUrl)));
        callback(matching);
      },
    },
    alarms: {
      onAlarm: event('alarm'),
      get: async (name) => alarms.get(name),
      create: async (name, settings) => alarms.set(name, { name, scheduledTime: settings.when ?? clock.now + settings.delayInMinutes * 60_000 }),
      clear: async (name) => alarms.delete(name),
    }, cookies: { onChanged: event('cookies') },
    storage: { local: {
      get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => local.has(key)).map((key) => [key, structuredClone(local.get(key))])),
      set: async (values) => { for (const [key, value] of Object.entries(values)) local.set(key, structuredClone(value)); },
    } },
    action: {}, tabs: { query: (_args, callback) => callback([]) },
  };
  if (native) {
    chrome.runtime.connectNative = () => ({
      onMessage: event('nativeMessage'),
      onDisconnect: event('nativeDisconnect'),
      postMessage: (msg) => {
        const reply = native(JSON.parse(JSON.stringify(msg)));
        if (reply?.then) reply.then((value) => listeners.nativeMessage({ reqId: msg.reqId, ...value }));
        else if (reply !== undefined) listeners.nativeMessage({ reqId: msg.reqId, ...reply });
      },
    });
    chrome.storage.session = {
      get: async (keys) => Object.fromEntries(keys.filter((key) => session.has(key)).map((key) => [key, session.get(key)])),
      set: async (values) => { for (const [key, value] of Object.entries(values)) session.set(key, value); },
      remove: async (keys) => { for (const key of keys) session.delete(key); },
    };
  }
  class TestDate extends Date { static now() { return clock.now; } }
  const context = vm.createContext({ chrome, console, Map, Set, String, Promise, Date: TestDate, JSON, URL, navigator: { userAgent: 'Windows isolated-test' }, importScripts() {}, setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; }, clearTimeout(id) { timers.delete(id); } });
  vm.runInContext(SOURCE, context, { filename: 'src/background.js' });
  const start = (filename, url = SHARED_URL, conflictAction) => vm.runInContext('startDownload', context)({ url, filename, conflictAction });
  const determine = (id, url = SHARED_URL) => {
    const output = { calls: [], async: false };
    output.async = listeners.filename({ id, url }, (suggestion) => output.calls.push(suggestion));
    return output;
  };
  const downloadRecord = (id, filename, extra = {}) => ({
    id, url: SHARED_URL, state: 'complete', exists: true, byExtensionId: chrome.runtime.id,
    filename: 'F:\\isolated\\' + filename.replaceAll('/', '\\'), fileSize: 100, ...extra,
  });
  const complete = (id, filename, extra) => {
    records.set(id, downloadRecord(id, filename, extra));
    listeners.changed({ id, state: { current: 'complete' } });
  };
  const pendingCounts = () => JSON.parse(vm.runInContext('JSON.stringify({ pending: pending.size, names: namedQueue.size, ids: namedById.size, waiters: filenameWaiters.size })', context));
  const message = (msg, sender = { id: chrome.runtime.id }) => new Promise((resolve) => listeners.message(msg, sender, (reply) => resolve(JSON.parse(JSON.stringify(reply)))));
  const settleAuto = () => vm.runInContext('autoIntakeMutation', context);
  const deliverAutoAlarm = (alarm) => listeners.alarm(alarm);
  const fireAutoAlarm = () => {
    const alarm = alarms.get(INTAKE_AUTO_ALARM);
    assert(alarm, 'the auto-recovery alarm must exist before it fires');
    clock.now = Math.max(clock.now, alarm.scheduledTime);
    alarms.delete(INTAKE_AUTO_ALARM);
    return listeners.alarm(alarm);
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return { chrome, callbacks, start, determine, complete, downloadRecord, flush, cancelled, pendingCounts, timers, records, message, session, local, alarms, clock, settleAuto, fireAutoAlarm, deliverAutoAlarm, startup: listeners.startup };
}

test('同 URL：較早請求啟動失敗，只刪自己的命名 entry，不誤用另一首歌名稱', async () => {
  const h = harness();
  const first = h.start('music/A.jpg');
  const second = h.start('music/B.jpg');
  await h.flush();
  h.chrome.runtime.lastError = { message: 'first request failed to start' };
  h.callbacks[0].callback(undefined);
  h.chrome.runtime.lastError = null;
  assert.equal((await first).ok, false);
  const name = h.determine(22);
  assert.equal(name.async, true);
  h.callbacks[1].callback(22);
  assert.equal(name.calls[0].filename, 'music/B.jpg');
  h.complete(22, 'music/B.jpg');
  assert.equal((await second).ok, true);
  assert.deepEqual(h.pendingCounts(), { pending: 0, names: 0, ids: 0, waiters: 0 });
});

test('同 URL：filename事件與API callback都亂序，仍以downloadId精確配對', async () => {
  const h = harness();
  const a = h.start('music/A.jpg');
  const b = h.start('music/B.jpg');
  await h.flush();
  const bName = h.determine(202);
  const aName = h.determine(101);
  assert.equal(aName.calls.length, 0);
  assert.equal(bName.calls.length, 0);
  h.callbacks[1].callback(202);
  h.callbacks[0].callback(101);
  assert.equal(aName.calls[0].filename, 'music/A.jpg');
  assert.equal(bName.calls[0].filename, 'music/B.jpg');
  h.complete(101, 'music/A.jpg'); h.complete(202, 'music/B.jpg');
  assert((await a).ok && (await b).ok);
  assert.deepEqual(h.pendingCounts(), { pending: 0, names: 0, ids: 0, waiters: 0 });
});

test('API callback先到：filename事件不用猜URL佇列順序', async () => {
  const h = harness();
  const a = h.start('music/A.jpg');
  const b = h.start('music/B.jpg');
  await h.flush();
  h.callbacks[1].callback(20); h.callbacks[0].callback(10);
  assert.equal(h.determine(20).calls[0].filename, 'music/B.jpg');
  assert.equal(h.determine(10).calls[0].filename, 'music/A.jpg');
  h.complete(10, 'music/A.jpg'); h.complete(20, 'music/B.jpg');
  await Promise.all([a, b]);
});

test('啟動同步throw和逾時後遲到callback都清理命名、不復活下載', async () => {
  const h = harness();
  h.chrome.downloads.download = () => { throw new Error('sync start failure'); };
  assert.equal((await h.start('music/sync.jpg')).ok, false);
  assert.equal(h.pendingCounts().names, 0);
  h.chrome.downloads.download = (options, callback) => h.callbacks.push({ options, callback });
  const delayed = h.start('music/late.jpg');
  await h.flush();
  const name = h.determine(40);
  const timeout = [...h.timers].find(([, item]) => item.delay === 180000);
  timeout[1].fn();
  assert.equal((await delayed).ok, false);
  h.callbacks[0].callback(40);
  assert.deepEqual(h.cancelled, [40]);
  assert.equal(name.calls.length, 1);
  assert.equal(name.calls[0], undefined, 'late callback releases the suggestion without claiming another request');
  assert.deepEqual(h.pendingCounts(), { pending: 0, names: 0, ids: 0, waiters: 0 });
});

test('合法A..B檔名可下載；絕對路徑、反斜線與真正 traversal segment拒絕', async () => {
  const h = harness();
  const good = h.start('music/A..B/A..B.mp3');
  await h.flush();
  assert.equal(h.callbacks.length, 1, 'internal periods are legal');
  h.callbacks[0].callback(1);
  assert.equal(h.determine(1).calls[0].filename, 'music/A..B/A..B.mp3');
  h.complete(1, 'music/A..B/A..B.mp3');
  assert.equal((await good).ok, true);
  for (const filename of ['/absolute.mp3', 'C:/absolute.mp3', 'music\\song.mp3', 'music/../song.mp3', 'music/./song.mp3']) {
    const result = await h.start(filename);
    assert.equal(result.ok, false, filename);
    assert.match(result.error, /檔名不合法/);
  }
  assert.equal(h.callbacks.length, 1);
});

test('同來源同目的地併行請求只派發一次，重啟後可用較舊的完整檔案', async () => {
  const h = harness();
  const first = h.start('music/song.jpg');
  const duplicate = h.start('MUSIC/SONG.jpg');
  await h.flush();
  assert.equal(h.callbacks.length, 1);
  h.callbacks[0].callback(42);
  h.determine(42);
  h.complete(42, 'music/song.jpg', { startTime: '2025-01-01T00:00:00Z' });
  assert.equal((await first).downloadId, 42);
  assert.equal((await duplicate).duplicateSkipped, true);

  const restarted = harness({ records: h.records });
  const copy = await restarted.start('music/song.jpg');
  assert.equal(copy.downloadId, 42);
  assert.equal(copy.duplicateSkipped, true);
  assert.equal(copy.mismatch, false);
  assert.equal(restarted.callbacks.length, 0);
});

function signedR2(version = 'first', signature = 'old') {
  const url = new URL('https://test.r2.cloudflarestorage.com/bucket/a.flac');
  for (const field of ['Algorithm', 'Credential', 'Date', 'Expires', 'Signature', 'SignedHeaders']) {
    url.searchParams.set('X-Amz-' + field, signature);
  }
  url.searchParams.set('versionId', version);
  return url.href;
}

test('R2 簽章更新可對上原請求的最終網址，保留真正的物件版本參數', async () => {
  const h = harness();
  h.records.set(8, h.downloadRecord(8, 'music/song (28).flac', { finalUrl: signedR2() }));
  const prior = await h.start('music/song.flac', signedR2('first', 'fresh'));
  assert.equal(prior.downloadId, 8);
  assert.equal(prior.duplicateSkipped, true);
  assert.equal(prior.mismatch, true);
  assert.match(prior.absolute, /song \(28\)\.flac$/);
  assert.equal(h.callbacks.length, 0);

  const versionUrl = signedR2('second', 'fresh');
  const newVersion = h.start('music/song.flac', versionUrl);
  await h.flush();
  assert.equal(h.callbacks.length, 1);
  h.callbacks[0].callback(9);
  h.determine(9, versionUrl);
  h.complete(9, 'music/song (29).flac', { url: versionUrl });
  assert.equal((await newVersion).downloadId, 9);

  const rawPlus = signedR2('A+B').replace('A%2BB', 'A+B');
  const encodedSpace = signedR2('A B').replace('A+B', 'A%20B');
  h.records.set(10, h.downloadRecord(10, 'music/song.flac', { url: rawPlus }));
  const encodedVersion = h.start('music/song.flac', encodedSpace);
  await h.flush();
  assert.equal(h.callbacks.length, 2, 'non-auth query bytes distinguish the resources');
  h.callbacks[1].callback(11);
  h.determine(11, encodedSpace);
  h.complete(11, 'music/song (30).flac', { url: encodedSpace });
  assert.equal((await encodedVersion).downloadId, 11);
});

test('下載歷史的其他目的地、其他擴充功能或已移除的檔案不能當作成功', async () => {
  const h = harness();
  h.records.set(1, h.downloadRecord(1, 'different/song.jpg'));
  h.records.set(2, h.downloadRecord(2, 'music/song.jpg', { byExtensionId: 'different-extension' }));
  h.records.set(3, h.downloadRecord(3, 'music/song.jpg', { exists: false }));
  const request = h.start('music/song.jpg');
  await h.flush();
  assert.equal(h.callbacks.length, 1);
  h.callbacks[0].callback(4);
  h.determine(4);
  h.complete(4, 'music/song.jpg');
  assert.equal((await request).downloadId, 4);
});

test('接續 Chrome 仍在執行的下載，並且尊重使用者暫停', async () => {
  const h = harness();
  h.records.set(4, h.downloadRecord(4, 'music/song.jpg', { state: 'in_progress', exists: false, fileSize: -1 }));
  const request = h.start('music/song.jpg');
  await h.flush();
  assert.equal(h.pendingCounts().pending, 1);
  assert.equal(h.callbacks.length, 0);
  h.complete(4, 'music/song.jpg');
  assert.equal((await request).duplicateSkipped, true);

  h.records.set(5, h.downloadRecord(5, 'music/paused.jpg', { state: 'in_progress', paused: true }));
  const paused = await h.start('music/paused.jpg');
  assert.equal(paused.ok, false);
  assert.equal(paused.noFallback, true);
  assert.equal(h.callbacks.length, 0);
});

test('舊來源和新簽章同時對應到同一個既有下載時，不丟掉原等待者', async () => {
  const h = harness();
  const originalPath = 'music/song (28).flac';
  const first = h.start(originalPath);
  await h.flush();
  h.callbacks[0].callback(4);
  h.determine(4);
  h.records.set(4, h.downloadRecord(4, originalPath, { finalUrl: signedR2(), state: 'in_progress' }));
  const reused = h.start('music/song.flac', signedR2('first', 'new'));
  await h.flush();
  assert.equal(h.callbacks.length, 1);
  h.complete(4, originalPath, { finalUrl: signedR2() });
  assert.equal((await first).ok, true);
  const result = await reused;
  assert.equal(result.duplicateSkipped, true);
  assert.equal(result.mismatch, true);
  assert.equal(result.desiredPath, 'music/song.flac');
});

test('結果不明禁止重抓；明確覆寫和 blob 保留原本下載行為', async () => {
  const h = harness();
  h.chrome.downloads.search = (_query, callback) => callback(undefined);
  const unknown = await h.start('music/song.jpg');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.noFallback, true);
  assert.equal(h.callbacks.length, 0);

  const forced = h.start('music/song.jpg', SHARED_URL, 'overwrite');
  const blob = h.start('music/song.jpg', 'blob:https://example.invalid/one');
  assert.deepEqual(h.callbacks.map(({ options }) => options.conflictAction), ['overwrite', 'uniquify']);
  for (const { callback } of h.callbacks) {
    h.chrome.runtime.lastError = { message: 'fixture failure' };
    callback(undefined);
  }
  assert.equal((await forced).ok, false);
  assert.equal((await blob).ok, false);
});

test('Chrome 在回傳下載 ID 前已經完成時，回讀實際檔案取得結果', async () => {
  const h = harness();
  const request = h.start('music/fast.jpg');
  await h.flush();
  h.complete(1, 'music/fast.jpg');
  h.callbacks[0].callback(1);
  assert.equal((await request).downloadId, 1);
  assert.deepEqual(h.pendingCounts(), { pending: 0, names: 0, ids: 0, waiters: 0 });
});

test('瀏覽器整理僅派送本擴充功能已完成、路徑一致的下載，並逐項回報結果', async () => {
  const calls = [];
  const h = harness({ native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    calls.push(msg);
    return { ok: true, exitCode: 1, data: { received: 2, copied: 1, skipped: 0, failed: 1,
      results: [{ index: 0, status: 'copied', kind: 'wav', format: 'flac' }, { index: 1, status: 'failed', code: 'SIZE_CHANGED' }] } };
  } });
  const own = h.chrome.runtime.id;
  const filename = (id, ext = 'wav') => `C:\\fixture\\曲庫\\Take ${id}.${ext}`;
  const record = (id, extra = {}) => h.records.set(id, { id, state: 'complete', fileSize: id * 100, filename: filename(id), exists: true, byExtensionId: own, ...extra });
  record(11, { filename: filename(11, 'flac') });
  record(12, { state: 'in_progress' });
  record(13, { byExtensionId: 'another-extension' });
  record(14);
  record(15);
  const file = (downloadId, filePath = filename(downloadId)) => ({ downloadId, path: filePath, taskId: `task-${downloadId}`, kind: 'wav', key: 'wav', size: 999 });
  const input = { type: 'ACE_HOST_BROWSER_INTAKE', root: '曲庫', files: [file(11, filename(11, 'flac')), file(12), file(13), file(14, filename(15)), file(15), file(11, filename(11, 'flac'))] };
  assert.equal((await h.message(input, { id: 'another-extension' })).ok, false);
  assert.equal((await h.message({ ...input, root: '..' })).ok, false);
  assert.deepEqual(calls, []);
  const response = await h.message(input);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'browser-intake');
  assert.equal(calls[0].root, '曲庫');
  assert.deepEqual(calls[0].files, [
    { path: filename(11, 'flac'), taskId: 'task-11', kind: 'wav', key: 'wav', size: 1100 },
    { path: filename(15), taskId: 'task-15', kind: 'wav', key: 'wav', size: 1500 },
  ]);
  assert.equal(response.ok, false);
  const { results, ...counts } = response.data;
  assert.deepEqual(counts, { received: 6, copied: 1, failed: 4, skipped: 1 });
  assert.equal(results.find((item) => item.index === 0).format, 'flac');
  assert.equal(results.find((item) => item.index === 4).code, 'SIZE_CHANGED');
  assert.equal(results.find((item) => item.index === 5).status, 'skipped');
});

test('自動修正檔名後使用本機工具回報的真實路徑，舊版整理工具提示升級', async () => {
  const from = 'C:\\fixture\\曲庫\\舊.wav';
  const to = 'C:\\fixture\\曲庫\\新 (2).wav';
  const calls = [];
  const h = harness({ native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    calls.push(msg);
    if (msg.cmd === 'move') return { ok: true, movedCount: 1, moved: [{ from, to }] };
    return { ok: false, error: 'unknown cmd: browser-intake' };
  } });
  h.records.set(1, { id: 1, filename: from, fileSize: 64, state: 'complete', byExtensionId: h.chrome.runtime.id, exists: false });
  await h.message({ type: 'ACE_HOST_MOVE', downloadId: 1, moves: [{ from, to: 'C:\\fixture\\曲庫\\新.wav' }] });
  const input = { type: 'ACE_HOST_BROWSER_INTAKE', root: '曲庫', files: [{ downloadId: 1, path: to, taskId: 'track-1', kind: 'wav', key: 'wav' }] };
  assert.equal((await h.message(input)).code, 'HOST_UPGRADE_REQUIRED');
  h.records.get(1).fileSize = -1;
  const restarted = harness({ local: h.local, records: h.records, native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    calls.push(msg);
    return { ok: true, data: { received: 1, copied: 1, skipped: 0, failed: 0, results: [{ index: 0, status: 'copied' }] } };
  } });
  assert.equal(restarted.session.size, 0);
  assert.equal((await restarted.message({ type: 'ACE_BROWSER_INTAKE_RETRY', root: '曲庫' })).data.copied, 1);
  assert.equal(calls[2].files[0].path, to);
});

function intakeFixture(h, downloadId, root = '曲庫') {
  const filename = `C:\\fixture\\${root}\\Take ${downloadId}.wav`;
  h.records.set(downloadId, { id: downloadId, state: 'complete', fileSize: 1024, filename, exists: true,
    startTime: '2026-11-23T04:00:00.000Z', byExtensionId: h.chrome.runtime.id, url: 'https://example.invalid/secret' });
  return { type: 'ACE_HOST_BROWSER_INTAKE', root, files: [{ downloadId, path: filename, taskId: `task-${downloadId}`, kind: 'wav', key: 'wav', url: 'https://example.invalid/secret' }] };
}

function successfulIntake(msg) {
  return { ok: true, data: { received: msg.files.length, copied: 0, skipped: msg.files.length, failed: 0,
    results: msg.files.map((_, index) => ({ index, status: 'skipped' })) } };
}

test('本機工具離線先保留已核對檔案，重啟後補整理且不重下載', async () => {
  const h = harness();
  const input = intakeFixture(h, 42);
  const offline = await h.message(input);
  assert.equal(offline.code, 'HOST_UNAVAILABLE');
  assert.equal(offline.pending, 1);
  assert.equal(offline.unknown, 0);
  const stored = h.local.get(INTAKE_QUEUE_KEY);
  assert.equal(stored.version, 1);
  assert.doesNotMatch(JSON.stringify(stored), /https?:|secret/);
  stored.entries[0].file = Object.fromEntries(Object.entries(stored.entries[0].file).reverse());
  const resumed = harness({ local: h.local, records: h.records, native: (msg) => {
    if (msg.cmd === 'ping') {
      assert.equal(h.local.get(INTAKE_QUEUE_KEY).entries[0].status, 'pending');
      return { ok: true };
    }
    assert.equal(h.local.get(INTAKE_QUEUE_KEY).entries[0].status, 'unknown');
    assert.equal(msg.cmd, 'browser-intake');
    assert.equal(msg.files[0].path, input.files[0].path);
    return successfulIntake(msg);
  } });
  await resumed.settleAuto();
  const scheduling = { autoEnabled: true, nextAt: resumed.clock.now + 30_000, blocked: null, autoRunning: false };
  assert.deepEqual(await resumed.message({ type: 'ACE_BROWSER_INTAKE_STATUS', root: '其他目錄' }), { ok: true, pending: 0, unknown: 0, failed: 0, ...scheduling });
  assert.deepEqual(await resumed.message({ type: 'ACE_BROWSER_INTAKE_STATUS', root: input.root }), { ok: true, pending: 1, unknown: 0, failed: 0, ...scheduling });
  assert.equal((await resumed.message({ ...input, enqueueOnly: true })).pending, 1);
  const repaired = await resumed.message({ type: 'ACE_BROWSER_INTAKE_RETRY', root: input.root });
  assert.equal(repaired.data.skipped, 1);
  assert.equal(repaired.pending + repaired.unknown + repaired.failed, 0);
  assert.equal(resumed.callbacks.length, 0);
});

test('整理寫入期間其他分頁仍可記錄下載，未確認結果只允許手動核對', async () => {
  let finish;
  let started;
  const local = new Map();
  let calls = 0;
  const began = new Promise((resolve) => { started = resolve; });
  const h = harness({ local, native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    calls++;
    assert.equal(local.get(INTAKE_QUEUE_KEY).entries[0].status, 'unknown');
    return new Promise((resolve) => { finish = resolve; started(msg); });
  } });
  const first = intakeFixture(h, 41);
  const inFlight = h.message(first);
  await began;
  const second = await h.message({ ...intakeFixture(h, 42), enqueueOnly: true });
  assert.deepEqual([second.pending, second.unknown], [1, 1]);
  const concurrent = await h.message(intakeFixture(h, 43));
  assert.equal(concurrent.code, 'INTAKE_BUSY');
  assert.equal(concurrent.pending, 2);
  assert.equal((await h.message({ type: 'ACE_BROWSER_INTAKE_STATUS' })).unknown, 1);

  finish({ ok: true, data: { received: 1, copied: 1, skipped: 0, failed: 0,
    results: [{ index: 0, status: 'copied' }], indexError: { message: 'index write failed' } } });
  assert.equal((await inFlight).code, 'HOST_NO_INTAKE_REPORT');
  assert.equal(calls, 1);
  const restarted = harness({ local, records: h.records, native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    calls++;
    return successfulIntake(msg);
  } });
  const repeated = await restarted.message(first);
  assert.equal(repeated.code, 'INTAKE_REVIEW_REQUIRED');
  const automatic = await restarted.message({ type: 'ACE_BROWSER_INTAKE_RETRY', root: '曲庫', pendingOnly: true, downloadIds: [41, 42] });
  assert.equal(automatic.data.skipped, 1);
  assert.equal(automatic.data.results[0].index, 1);
  assert.deepEqual([automatic.pending, automatic.unknown], [1, 1]);
  assert.equal(calls, 2);
  const manual = await restarted.message({ type: 'ACE_BROWSER_INTAKE_RETRY', root: '曲庫' });
  assert.equal(manual.data.skipped, 2);
  assert.deepEqual([manual.pending, manual.unknown], [0, 0]);
  assert.equal(restarted.callbacks.length, 0);
});

test('確定曲庫忙碌保留待整理，暫存寫入失敗不派送', async () => {
  let nativeCalls = 0;
  const h = harness({ native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    nativeCalls++;
    return { ok: true, data: { ok: false, code: 'LIBRARY_BUSY', retryable: true, received: 0 } };
  } });
  const reply = await h.message(intakeFixture(h, 31));
  assert.equal(reply.code, 'LIBRARY_BUSY');
  assert.deepEqual([reply.pending, reply.unknown], [1, 0]);

  h.chrome.storage.local.set = async () => { throw new Error('quota exceeded'); };
  assert.equal((await h.message(intakeFixture(h, 32))).code, 'INTAKE_QUEUE_UNAVAILABLE');
  assert.equal(nativeCalls, 1);
});

test('重新整理前核對 Chrome 下載紀錄，編號被重用就保留失敗狀態', async () => {
  let nativeCalls = 0;
  const h = harness({ native: () => { nativeCalls++; return { ok: true }; } });
  const input = intakeFixture(h, 37);
  assert.equal((await h.message({ ...input, enqueueOnly: true })).pending, 1);
  h.records.get(37).startTime = '2026-11-23T05:00:00.000Z';
  const retry = await h.message({ type: 'ACE_BROWSER_INTAKE_RETRY', root: input.root });
  assert.deepEqual([retry.pending, retry.unknown, retry.failed], [0, 0, 1]);
  assert.equal(retry.data.results[0].code, 'UNVERIFIED_DOWNLOAD');
  assert.equal(nativeCalls, 0);
});

const autoStatus = (h) => h.message({ type: 'ACE_BROWSER_INTAKE_STATUS' });
const setAutoEnabled = (h, enabled) => h.message({ type: 'ACE_BROWSER_INTAKE_AUTO_CONFIG', enabled });

test('自動補整理遇到忙碌退避，新增項目保留原期限，啟動後從安全批次續跑', async () => {
  let hostBusy = true;
  const nativeCalls = [];
  const native = (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    if (msg.cmd !== 'browser-intake') return { ok: false };
    nativeCalls.push(msg.files.map((file) => file.taskId));
    return hostBusy ? { ok: true, data: { code: 'LIBRARY_BUSY', retryable: true } } : successfulIntake(msg);
  };
  const h = harness({ native });
  await h.settleAuto();
  assert.equal(h.alarms.size, 0, 'empty queues require no recurring timer');
  await h.message({ ...intakeFixture(h, 1), enqueueOnly: true });
  await h.settleAuto();
  assert.equal((await autoStatus(h)).nextAt, h.clock.now + 30_000);
  await h.fireAutoAlarm();
  const delayed = await autoStatus(h);
  assert.deepEqual([delayed.pending, delayed.unknown, delayed.nextAt], [1, 0, h.clock.now + 60_000]);
  assert.equal(h.local.get(INTAKE_AUTO_KEY).attempt, 1, 'pending→unknown→pending storage changes cannot reset retry state');
  await h.message({ ...intakeFixture(h, 2, '另一個目錄'), enqueueOnly: true });
  await h.settleAuto();
  assert.equal((await autoStatus(h)).nextAt, delayed.nextAt, 'new completions cannot reset an existing backoff');

  // Chrome may clear one-shots across application restarts; the waiting entries and backoff remain persisted.
  hostBusy = false;
  const resumed = harness({ local: h.local, records: h.records, native, clock: { now: delayed.nextAt + 9000 } });
  resumed.startup();
  await resumed.settleAuto();
  assert.equal((await autoStatus(resumed)).nextAt, resumed.clock.now + 30_000);
  assert.equal(resumed.local.get(INTAKE_AUTO_KEY).attempt, 1);
  assert(await resumed.chrome.alarms.get(INTAKE_AUTO_ALARM));
  await resumed.fireAutoAlarm();
  assert.equal((await autoStatus(resumed)).pending, 1);
  await resumed.fireAutoAlarm();
  assert.deepEqual(nativeCalls, [['task-1'], ['task-1'], ['task-2']]);
  assert.equal((await autoStatus(resumed)).nextAt, null);
  assert.equal(resumed.alarms.has(INTAKE_AUTO_ALARM), false);
  assert.equal(resumed.callbacks.length, 0, 'recovery does not issue downloads');
});

test('冷啟動 worker 收到到期的一次性 alarm，沒有 alarm 記錄也派送一次', async () => {
  const original = harness();
  await original.message({ ...intakeFixture(original, 1), enqueueOnly: true });
  await original.settleAuto();
  const alarm = original.alarms.get(INTAKE_AUTO_ALARM);
  let writes = 0;
  const cold = harness({ local: original.local, records: original.records, clock: { now: alarm.scheduledTime }, native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    writes++;
    return successfulIntake(msg);
  } });
  await cold.settleAuto();
  assert.equal(cold.alarms.has(INTAKE_AUTO_ALARM), false);
  assert.equal((await autoStatus(cold)).nextAt, alarm.scheduledTime);
  await cold.deliverAutoAlarm(alarm);
  await cold.deliverAutoAlarm(alarm);
  assert.equal(writes, 1);
  assert.equal((await autoStatus(cold)).pending, 0);
});

test('自動補整理每輪至多 12 個，永遠不派送需確認與失敗項目', async () => {
  const calls = [];
  const h = harness({ native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    calls.push(msg.files.map((file) => file.taskId));
    if (msg.files[0].taskId === 'task-1') return { ok: false, error: 'reply lost' };
    if (msg.files[0].taskId === 'task-2') return { ok: true, data: { received: 1, copied: 0, skipped: 0, failed: 1, results: [{ index: 0, status: 'failed' }] } };
    return successfulIntake(msg);
  } });
  assert.equal((await h.message(intakeFixture(h, 1))).unknown, 1);
  assert.equal((await h.message(intakeFixture(h, 2))).failed, 1);
  const files = Array.from({ length: 14 }, (_, i) => intakeFixture(h, i + 3).files[0]);
  await h.message({ type: 'ACE_HOST_BROWSER_INTAKE', root: '曲庫', files, enqueueOnly: true });
  await h.settleAuto();
  await h.fireAutoAlarm();
  await h.fireAutoAlarm();
  assert.deepEqual(calls.map((group) => group.length), [1, 1, 12, 2]);
  assert.deepEqual(calls.slice(2).flat(), files.map((file) => file.taskId));
  const status = await autoStatus(h);
  assert.deepEqual([status.pending, status.unknown, status.failed, status.nextAt], [0, 1, 1, null]);
  assert.equal(h.alarms.has(INTAKE_AUTO_ALARM), false);
});

test('暫停可中止尚未派送的自動補整理，暫停與復原會跨 worker 保留', async () => {
  let completePing;
  let pinged;
  let writes = 0;
  const ready = new Promise((resolve) => { pinged = resolve; });
  const h = harness({ native: (msg) => {
    if (msg.cmd === 'ping') return new Promise((resolve) => { completePing = resolve; pinged(); });
    writes++;
    return successfulIntake(msg);
  } });
  await h.message({ ...intakeFixture(h, 4), enqueueOnly: true });
  await h.settleAuto();
  const run = h.fireAutoAlarm();
  await ready;
  assert.equal((await autoStatus(h)).autoRunning, true);
  assert.equal((await setAutoEnabled(h, false)).autoEnabled, false);
  completePing({ ok: true });
  await run;
  assert.equal(writes, 0);
  assert.equal((await autoStatus(h)).pending, 1);
  assert.equal(h.alarms.has(INTAKE_AUTO_ALARM), false);
  const resumed = harness({ local: h.local, records: h.records, native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    writes++;
    return successfulIntake(msg);
  } });
  await resumed.settleAuto();
  assert.equal((await autoStatus(resumed)).autoEnabled, false);
  assert.equal(resumed.alarms.size, 0);
  assert.equal((await setAutoEnabled(resumed, true)).nextAt, resumed.clock.now + 30_000);
  await resumed.fireAutoAlarm();
  assert.equal(writes, 1);
});

test('本機工具 ping 期間開始前景下載，仍讓出尚未派送的整理批次', async () => {
  let releasePing;
  let pinged;
  let writes = 0;
  const ready = new Promise((resolve) => { pinged = resolve; });
  const h = harness({ native: (msg) => {
    if (msg.cmd === 'ping') return new Promise((resolve) => { releasePing = resolve; pinged(); });
    writes++;
    return successfulIntake(msg);
  } });
  await h.message({ ...intakeFixture(h, 4), enqueueOnly: true });
  await h.settleAuto();
  const run = h.fireAutoAlarm();
  await ready;
  const foreground = h.start('music/current.mp3');
  await h.flush();
  h.callbacks[0].callback(83);
  releasePing({ ok: true });
  await run;
  h.complete(83, 'music/current.mp3');
  await foreground;
  assert.equal(writes, 0);
  assert.equal((await autoStatus(h)).pending, 1);
  assert.equal(h.local.get(INTAKE_AUTO_KEY).attempt, 0);
  assert.equal((await autoStatus(h)).nextAt, h.clock.now + 30_000);
});

test('前景下載延後自動補整理但不增加退避；舊版工具只在明確恢復後追試', async () => {
  let outdated = true;
  let nativeCalls = 0;
  const h = harness({ native: (msg) => {
    if (msg.cmd === 'ping') return { ok: true };
    nativeCalls++;
    return outdated ? { ok: false, error: 'unknown cmd: browser-intake' } : successfulIntake(msg);
  } });
  await h.message({ ...intakeFixture(h, 41), enqueueOnly: true });
  await h.settleAuto();
  const foreground = h.start('music/current.mp3');
  await h.flush();
  h.callbacks[0].callback(70);
  await h.fireAutoAlarm();
  assert.equal(nativeCalls, 0);
  assert.equal(h.local.get(INTAKE_AUTO_KEY).attempt, 0);
  assert.equal((await autoStatus(h)).nextAt, h.clock.now + 30_000);
  h.complete(70, 'music/current.mp3');
  await foreground;
  await h.fireAutoAlarm();
  assert.equal((await autoStatus(h)).blocked, 'HOST_UPGRADE_REQUIRED');
  assert.equal(nativeCalls, 1);
  await h.message(intakeFixture(h, 42));
  assert.equal(nativeCalls, 1, 'new automatic batches do not repeatedly ping a known old host');
  assert.equal(h.alarms.has(INTAKE_AUTO_ALARM), false);
  outdated = false;
  const manual = await h.message({ type: 'ACE_BROWSER_INTAKE_RETRY', root: '曲庫' });
  assert.equal(manual.data.skipped, 2);
  assert.equal((await autoStatus(h)).blocked, null);
  assert.equal(nativeCalls, 2);
});

function shuffleHarness(state, stored = new Map()) {
  const source = PLAYER.slice(PLAYER.indexOf('  function shuffled('), PLAYER.indexOf('  async function playFile('));
  const context = vm.createContext({
    state, library: { fileAliases: {} }, files: new Map(['a', 'b', 'c'].map((id) => [id, {}])), playable: Boolean, failedFiles: new Set(),
    SHUFFLE_KEY: 'test-cycle', shuffleCycle: { order: [], cursor: -1, signature: '' }, followingShuffleCycle: null,
    localStorage: { getItem: (key) => stored.get(key) || null, setItem: (key, value) => stored.set(key, value) },
  });
  vm.runInContext(ALIAS_HELPERS + source, context);
  return { stored, context, reset: () => vm.runInContext('resetShuffleCycle()', context), next: () => vm.runInContext('shuffleNeighbor(1)', context), advance(plan) { context.plan = plan; vm.runInContext('advanceShuffle(plan)', context); state.currentFileId = plan.id; vm.runInContext('saveShuffleCycle()', context); }, load: () => vm.runInContext('loadShuffleCycle()', context) };
}

test('播放器shuffle：repeat off固定一輪耗盡停止，只有all才建下一輪', () => {
  const state = { queue: ['a', 'b', 'c'], currentFileId: 'a', repeat: 'off', shuffle: true };
  const h = shuffleHarness(state); h.reset();
  const visited = ['a'];
  for (let n = 0; n < 2; n += 1) { const plan = h.next(); assert(plan); visited.push(plan.id); h.advance(plan); }
  assert.equal(new Set(visited).size, 3);
  assert.equal(h.next(), null);
  state.repeat = 'all';
  const restarted = h.next();
  assert(restarted.restart);
  assert.notEqual(restarted.id, state.currentFileId, 'new round avoids repeating its boundary song when alternatives exist');
});

test('播放器shuffle：刪除目前曲後不重播已消耗前綴，新增曲只進未播區', () => {
  const state = { queue: ['a', 'b'], currentFileId: 'a', repeat: 'off', shuffle: true };
  const h = shuffleHarness(state); h.reset();
  state.queue = ['b'];
  assert.equal(h.next().id, 'b');
  state.queue.push('c');
  const visited = [];
  for (let n = 0; n < 2; n += 1) { const plan = h.next(); visited.push(plan.id); h.advance(plan); }
  assert.deepEqual(visited.slice().sort(), ['b', 'c']);
  assert.equal(h.next(), null);
});

test('播放器shuffle：固定順序與cursor重載後仍然耗盡，不因恢復而從頭循環', () => {
  const state = { queue: ['a', 'b'], currentFileId: 'a', repeat: 'off', shuffle: true };
  const h = shuffleHarness(state); h.reset(); h.advance(h.next());
  const restored = shuffleHarness(state, h.stored); restored.load();
  assert.equal(restored.next(), null);
});

test('播放器pending journal：在途PUT未回時仍同步保留最後queue/favorite/playlist，安全重基只認精確前次提交', () => {
  const stored = new Map();
  const state = { revision: 7, queue: ['a'], playlists: [{ id: 'one', name: '第一張', fileIds: ['a'] }], favorites: ['track-a'], history: [], volume: .8, repeat: 'off', shuffle: false, currentFileId: 'a', currentTime: 0 };
  const old = JSON.parse(JSON.stringify(state));
  state.queue.push('b'); state.favorites.push('track-b'); state.playlists.push({ id: 'late', name: '關窗前最後編輯', fileIds: ['b'] });
  const context = vm.createContext({
    state, library: { fileAliases: {} }, files: new Map(), aliasResolutionIssues: [], initialized: true, saving: true, JOURNAL_KEY: 'draft:active', JOURNAL_PREFIX: 'draft:', lastSavedSnapshot: '',
    inFlightSnapshot: { baseRevision: 7, pending: old },
    localStorage: { getItem: (key) => stored.get(key) || null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) },
  });
  const helpers = PLAYER.slice(PLAYER.indexOf('  function normalizedState('), PLAYER.indexOf('  function changed('));
  vm.runInContext(helpers + ALIAS_HELPERS, context);
  vm.runInContext('persistPendingJournal()', context);
  const draft = JSON.parse(stored.get('draft:active'));
  assert.deepEqual(draft.pending.queue, ['a', 'b']);
  assert.deepEqual(draft.pending.favorites, ['track-a', 'track-b']);
  assert.equal(draft.pending.playlists[1].name, '關窗前最後編輯');
  assert.equal(draft.inFlight.pending.playlists.length, 1, 'in-flight snapshot cannot mutate with later edits');
  context.saving = false;
  context.draft = draft;
  context.server = { ...old, revision: 8 };
  assert.equal(vm.runInContext('draftCanApply(draft,server)', context), true);
  context.server = { ...old, volume: .3, revision: 8 };
  assert.equal(vm.runInContext('draftCanApply(draft,server)', context), false);
  context.server = { ...old, revision: 9 };
  assert.equal(vm.runInContext('draftCanApply(draft,server)', context), false);
  assert(stored.has('draft:active'), 'unsafe recovery never discards the pending original');
});

test('播放器alias：最多32 hops只映到actual檔，cycle/過長/不存在target保留原ID', () => {
  const aliases = { old: 'middle', middle: 'actual', cycleA: 'cycleB', cycleB: 'cycleA', lost: 'missing' };
  for (let index = 0; index < 32; index += 1) aliases['x' + index] = 'x' + (index + 1);
  const context = vm.createContext({ library: { fileAliases: aliases }, files: new Map([['actual', {}], ['x32', {}], ['x33', {}]]) });
  vm.runInContext(ALIAS_HELPERS, context);
  assert.equal(vm.runInContext("resolveFileAlias('old')", context), 'actual');
  assert.equal(vm.runInContext("resolveFileAlias('x0')", context), 'x32');
  assert.equal(vm.runInContext("resolveFileAlias('cycleA')", context), 'cycleA');
  assert.equal(vm.runInContext("resolveFileAlias('lost')", context), 'lost');
  aliases.x32 = 'x33';
  assert.equal(vm.runInContext("resolveFileAlias('x0')", context), 'x0');
});

test('播放器順序cursor：alias收斂後兩個相同fileId位置仍各播一次，repeat off不循環', () => {
  const state = { queue: ['a', 'a'], currentFileId: 'a', repeat: 'off', shuffle: false };
  const context = vm.createContext({ state, library: { fileAliases: {} }, files: new Map([['a', {}]]), playable: Boolean, failedFiles: new Set(), LINEAR_KEY: 'linear', linearCycle: { order: [], cursor: -1, signature: '' }, localStorage: { getItem: () => null, setItem() {} } });
  const source = PLAYER.slice(PLAYER.indexOf('  function saveLinearCycle('), PLAYER.indexOf('  async function playFile('));
  vm.runInContext(ALIAS_HELPERS + source, context);
  vm.runInContext('resetLinearCycle()', context);
  const plan = vm.runInContext('linearNeighbor(1)', context);
  assert.equal(plan.id, 'a'); assert.equal(plan.index, 1);
  context.plan = plan;
  vm.runInContext('advanceLinear(plan)', context);
  assert.equal(vm.runInContext('linearNeighbor(1)', context), null);
});

test('播放器待核對篩選不把已有來源紀錄的正常下載混成未確認', () => {
  const sample = ['verified','recorded','uncertain'].map(status=>({id:status,title:status,status,files:[]}));
  const context=vm.createContext({library:{tracks:sample,files:sample},view:'library',query:'',statusFilter:'uncertain',formatFilter:'all',bpmFilter:'all',keyFilter:'all',sort:{key:'order'},isPlaylistView:()=>false,favorite:()=>false,formatStatus:(track,kind)=>({status:kind==='mp3'?track.status:'unsupported'}),validityOf:file=>file.status,formatOf:()=> 'mp3',files:new Map(),state:{history:[]},analysisOfTrack:()=>null,analysisOfFile:()=>null,bpmMatches:()=>true,keyMatches:()=>true});
  vm.runInContext(PLAYER.slice(PLAYER.indexOf('  function rowsForView('),PLAYER.indexOf('  function sortValue(')),context);
  assert.deepEqual(Array.from(vm.runInContext('rowsForView().map(row=>row.id)',context)),['uncertain']);
  context.view='local';
  assert.deepEqual(Array.from(vm.runInContext('rowsForView().map(row=>row.id)',context)),['uncertain']);
});
