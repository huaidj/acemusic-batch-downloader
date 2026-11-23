import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { organizeBrowserIntake, BROWSER_INTAKE_MANIFEST } from '../../agent/lib/browser-intake.mjs';
import { buildLocalDownloadIndex } from '../../agent/lib/local-index.mjs';

function wav(sample) {
    const buffer = Buffer.alloc(48);
    buffer.write('RIFF'); buffer.writeUInt32LE(40, 4); buffer.write('WAVEfmt ', 8);
    buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(48000, 24); buffer.writeUInt32LE(96000, 28);
    buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36);
    buffer.writeUInt32LE(4, 40); buffer.writeInt16LE(sample, 44);
    return buffer;
}

function flacFixture() {
    // STREAMINFO and the start of a frame, sufficient to exercise the restricted container check.
    const buffer = Buffer.alloc(48);
    buffer.write('fLaC'); buffer[4] = 0x80; buffer.writeUIntBE(34, 5, 3);
    buffer.writeUIntBE(48000 << 4, 18, 3); buffer[42] = 0xff; buffer[43] = 0xf8;
    return buffer;
}

const song = (taskId) => ({ task_id: taskId, status: 'succeeded', capability: 'music_generate', model: 'acemusic-v1.1', local_audio: `/data/${taskId}.mp3`, meta: { title: `Different cloud title for ${taskId}` } });

async function setup(t) {
    const parent = await fsp.realpath(os.tmpdir());
    const base = await fsp.mkdtemp(path.join(parent, 'ace-browser-intake-fixture-'));
    const browserDownloadDir = path.join(base, 'Downloads');
    const cfg = { downloadDir: path.join(base, 'Library'), stateDir: path.join(base, 'State'), baseUrl: 'https://acemusic.ai' };
    const root = '自訂曲庫';
    const library = path.join(cfg.downloadDir, root);
    const browserLibrary = path.join(browserDownloadDir, root);
    await Promise.all([fsp.mkdir(browserDownloadDir), fsp.mkdir(library, { recursive: true }), fsp.mkdir(cfg.stateDir)]);
    t.after(async () => {
        const real = await fsp.realpath(base);
        assert.equal(path.dirname(real), parent);
        assert.match(path.basename(real), /^ace-browser-intake-fixture-/);
        await fsp.rm(real, { recursive: true, force: true });
    });
    return { base, browserDownloadDir, root, library, browserLibrary, cfg };
}

async function store(folder, relative, bytes) {
    const file = path.join(folder, relative);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, bytes);
    return file;
}
const record = (file, taskId, bytes, kind = 'wav', key = kind) => ({ path: file, taskId, kind, key, size: bytes.length });

test('a busy library leaves this browser batch completely untouched', async (t) => {
    const fixture = await setup(t);
    const bytes = wav(42);
    const source = await store(fixture.browserLibrary, 'take-A/Busy.wav', bytes);
    const lock = path.join(fixture.cfg.stateDir, 'library-write.lock');
    const holder = JSON.stringify({ pid: process.pid, token: 'fixture-other-writer' });
    await fsp.writeFile(lock, holder, { flag: 'wx' });
    await assert.rejects(organizeBrowserIntake({ ...fixture, files: [record(source, 'take_A', bytes)], leaseWaitMs: 5 }), { code: 'LIBRARY_BUSY' });
    assert.deepEqual(await fsp.readdir(fixture.library), []);
    assert.deepEqual(await fsp.readFile(source), bytes);
    assert.equal(await fsp.readFile(lock, 'utf8'), holder);
});

test('browser batch copies exact bytes, separates FLAC, retains distinct takes, and preserves identity on retry', async (t) => {
    const fixture = await setup(t);
    const first = wav(11), second = wav(22), flac = flacFixture();
    const a = await store(fixture.browserLibrary, 'take-A/同名.wav', first);
    const b = await store(fixture.browserLibrary, 'take-B/同名.wav', second);
    const c = await store(fixture.browserLibrary, 'take-C/站方提供的WAV.wav', flac);
    const entries = [record(a, 'take_A', first), record(b, 'take_B', second), record(c, 'take_C', flac)];
    const result = await organizeBrowserIntake({ ...fixture, files: entries });
    assert.equal(result.ok, true);
    assert.deepEqual([result.received, result.copied, result.skipped, result.failed], [3, 3, 0, 0]);
    assert.deepEqual(result.results.map(({ format }) => format), ['wav', 'wav', 'flac']);
    assert.match(result.results[2].relativePath, /^成品FLAC\/.*\.flac$/);
    assert.notEqual(result.results[0].relativePath, result.results[1].relativePath);
    for (let index = 0; index < entries.length; index++) {
        const original = await fsp.readFile(entries[index].path);
        assert.deepEqual(await fsp.readFile(path.join(fixture.library, result.results[index].relativePath)), original);
    }
    const retry = await organizeBrowserIntake({ ...fixture, files: entries });
    assert.deepEqual([retry.copied, retry.skipped, retry.failed], [0, 3, 0]);
    const catalogue = JSON.parse(await fsp.readFile(path.join(fixture.library, BROWSER_INTAKE_MANIFEST), 'utf8'));
    assert.equal(catalogue.items.length, 3);
    const index = await buildLocalDownloadIndex({ ...fixture, songs: entries.map((entry) => song(entry.taskId)) });
    assert.equal(index.byTask.take_A.downloaded.wav, true);
    assert.equal(index.byTask.take_B.downloaded.wav, true);
    assert.equal(index.byTask.take_C.downloaded.wav, false);
    assert.equal(index.byTask.take_C.files[0].kind, 'audio');
    assert.equal(index.byTask.take_C.files[0].format, 'flac');
    assert.equal(index.byTask.take_B.files[0].evidence.source, 'browser_intake');

    await fsp.writeFile(path.join(fixture.library, result.results[1].relativePath), wav(999));
    const changed = await buildLocalDownloadIndex({ ...fixture, songs: entries.map((entry) => song(entry.taskId)) });
    assert.equal(changed.byTask.take_B.downloaded.wav, false);
    assert.equal(changed.byTask.take_B.problems.some((problem) => problem.code === 'BROWSER_INTAKE_FILE_CHANGED'), true);
});

test('browser batch refuses incomplete and outside files plus nested links without blocking valid items', async (t) => {
    const fixture = await setup(t);
    const data = wav(4), bad = Buffer.from('{"status":"error"}');
    const good = await store(fixture.browserLibrary, 'valid.wav', data);
    const invalid = await store(fixture.browserLibrary, 'fake.wav', bad);
    const outside = await store(fixture.base, 'Other/外部.wav', data);
    const junction = path.join(fixture.browserLibrary, 'nested');
    await fsp.symlink(path.dirname(outside), junction, 'junction');
    const files = [record(good, 'take_A', data), record(invalid, 'take_B', bad), record(outside, 'take_C', data),
        record(path.join(junction, path.basename(outside)), 'take_D', data), { ...record(good, 'take_E', data), size: 400 }];
    const result = await organizeBrowserIntake({ ...fixture, files });
    assert.equal(result.ok, false);
    assert.deepEqual([result.copied, result.skipped, result.failed], [1, 0, 4]);
    assert.deepEqual(result.results.slice(1).map(({ code }) => code), ['INTAKE_FORMAT_MISMATCH', 'INTAKE_PATH_OUTSIDE', 'INTAKE_LINK_REJECTED', 'INTAKE_SIZE_MISMATCH']);
    assert.deepEqual(await fsp.readFile(outside), data);
});

test('the scoped Downloads junction follows only the configured library and restores browser history evidence', async (t) => {
    const fixture = await setup(t);
    const previous = process.env.ACE_BROWSER_DOWNLOAD_DIR;
    process.env.ACE_BROWSER_DOWNLOAD_DIR = fixture.browserDownloadDir;
    t.after(() => { if (previous === undefined) delete process.env.ACE_BROWSER_DOWNLOAD_DIR; else process.env.ACE_BROWSER_DOWNLOAD_DIR = previous; });
    const bytes = wav(127);
    const target = await store(fixture.library, 'Track/Audio/原檔.wav', bytes);
    await fsp.symlink(fixture.library, fixture.browserLibrary, 'junction');
    const alias = path.join(fixture.browserLibrary, path.relative(fixture.library, target));
    const track = song('take_alias');
    await fsp.writeFile(path.join(fixture.cfg.stateDir, 'browser-download-state.json'), JSON.stringify({ history: { [track.task_id]: { files: { wav: { absolute: alias, bytes: bytes.length } } } } }));
    const before = await buildLocalDownloadIndex({ ...fixture, songs: [track] });
    assert.equal(before.byTask[track.task_id].downloaded.wav, true);
    const result = await organizeBrowserIntake({ ...fixture, files: [record(alias, track.task_id, bytes)] });
    assert.equal(result.ok, true);
    assert.equal(result.copied, 1);
    const other = await store(fixture.base, 'Unrelated/原檔.wav', bytes);
    await fsp.unlink(fixture.browserLibrary);
    await fsp.symlink(path.dirname(other), fixture.browserLibrary, 'junction');
    const rejected = await organizeBrowserIntake({ ...fixture, files: [record(path.join(fixture.browserLibrary, path.basename(other)), track.task_id, bytes)] });
    assert.equal(rejected.results[0].code, 'INTAKE_LINK_REJECTED');
});
