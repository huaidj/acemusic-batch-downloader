// Copy completed Chrome downloads into the configured library with exact provenance.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { config, localSettings, writeJson } from './config.mjs';
import { inspectAudioFile } from './audio-library.mjs';
import { withLibraryWriteLease } from './library-lease.mjs';

export const BROWSER_INTAKE_MANIFEST = '_browser-intake.json';
export const BROWSER_INTAKE_SCHEMA = 'ace_browser_intake_v1';
export const BROWSER_INTAKE_MAX_FILES = 200;

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac', 'aif', 'aiff', 'aifc']);
const COVER_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);
const KINDS = new Set(['mp3', 'wav', 'stems', 'cover', 'midi', 'musicxml']);
const FOLDERS = { mp3: '成品MP3', wav: '成品WAV', flac: '成品FLAC', stems: '採樣包', cover: '封面', midi: 'MIDI', musicxml: 'MusicXML' };
const FILE_NAME = /^[^<>:"/\\|?*\u0000-\u001f\u007f]+$/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const VALID_ID = /^[A-Za-z0-9_-]{1,128}$/;

const error = (code, message) => Object.assign(new Error(message), { code });
const displayPath = (value) => value.split(path.sep).join('/');
const comparePath = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
const samePath = (a, b) => comparePath(path.resolve(a)) === comparePath(path.resolve(b));
const inside = (root, candidate) => {
    const relative = path.relative(root, candidate);
    return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const safeName = (value) => typeof value === 'string' && FILE_NAME.test(value) && !/[. ]$/.test(value) && !DEVICE_NAME.test(value);
const sizeOf = (stat) => Number(stat.size);
const unchanged = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const idDigest = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function browserDownloadsBase(cfg = config()) {
    const configured = localSettings(cfg.stateDir).browserDownloadDir;
    return process.env.ACE_BROWSER_DOWNLOAD_DIR || (typeof configured === 'string' && configured.trim()) || path.join(os.homedir(), 'Downloads');
}

export function validBrowserIntakeReference({ taskId, kind, key } = {}) {
    return typeof taskId === 'string' && VALID_ID.test(taskId) && KINDS.has(kind) &&
        (kind === 'stems' ? typeof key === 'string' && /^stem:[A-Za-z0-9_.-]{1,124}$/.test(key) : key === kind);
}

export function browserIntakeDestination({ kind, format } = {}) {
    if (kind === 'wav' && format === 'flac') return FOLDERS.flac;
    if (kind === 'wav' && format !== 'wav' || kind === 'mp3' && format !== 'mp3') return null;
    if (kind === 'stems' && !AUDIO_EXTENSIONS.has(format)) return null;
    if (kind === 'cover' && !COVER_EXTENSIONS.has(format)) return null;
    if (kind === 'midi' && !['mid', 'midi'].includes(format)) return null;
    if (kind === 'musicxml' && !['musicxml', 'xml'].includes(format)) return null;
    return FOLDERS[kind] || null;
}

function safeError(cause) {
    if (cause.code === 'ENOENT') return { code: 'FILE_MISSING', message: '找不到已下載檔案。' };
    if (cause.code === 'EACCES' || cause.code === 'EPERM') return { code: 'FILE_UNAVAILABLE', message: '檔案暫時無法讀寫。' };
    if (cause.code === 'ENOSPC') return { code: 'DISK_FULL', message: '曲庫磁碟空間不足。' };
    if (/^(?:INTAKE_|LIBRARY_BUSY)/.test(cause.code || '')) return { code: cause.code, message: cause.message };
    return { code: 'INTAKE_FAILED', message: '整理失敗，下載檔案仍保留。' };
}

async function regular(file) {
    const stat = await fsp.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw error('INTAKE_NOT_FILE', '只整理已完成的一般檔案。');
    return stat;
}

async function ensureLibrary(downloadDir, root) {
    const base = await fsp.realpath(downloadDir);
    const directory = path.join(base, root);
    await ensureDirectory(directory);
    if (!samePath(await fsp.realpath(directory), directory)) throw error('INTAKE_BAD_LIBRARY', '曲庫必須是本機的真實目錄。');
    return directory;
}

async function ensureDirectory(directory) {
    try { await fsp.mkdir(directory); } catch (cause) { if (cause.code !== 'EEXIST') throw cause; }
    const stat = await fsp.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw error('INTAKE_LINK_REJECTED', '整理目錄不可包含連結。');
}

async function sourcePath(roots, requested) {
    if (typeof requested !== 'string' || requested.length > 1024 || !path.isAbsolute(requested) || /^\\\\[?.]\\/.test(requested)) {
        throw error('INTAKE_PATH_OUTSIDE', '來源不在下載資料夾內。');
    }
    const parts = requested.slice(path.parse(requested).root.length).split(/[\\/]/);
    if (parts.some((part) => !safeName(part))) throw error('INTAKE_PATH_OUTSIDE', '來源檔名或路徑不正確。');
    const source = path.resolve(requested);
    const allowed = roots.find((candidate) => inside(candidate.lexical, source));
    if (!allowed) throw error('INTAKE_PATH_OUTSIDE', '來源不在這個 ACE 下載資料夾或曲庫內。');
    const relative = path.relative(allowed.lexical, source);
    const rootStat = await fsp.lstat(allowed.lexical);
    const home = await fsp.realpath(allowed.lexical);
    if (!samePath(home, allowed.canonical) && !(allowed.browser && rootStat.isSymbolicLink() && samePath(home, allowed.library))) {
        throw error('INTAKE_LINK_REJECTED', '下載資料夾的連結未指向設定的 ACE 曲庫。');
    }
    const components = relative.split(path.sep);
    let current = home;
    for (const component of components) {
        current = path.join(current, component);
        if ((await fsp.lstat(current)).isSymbolicLink()) throw error('INTAKE_LINK_REJECTED', '整理來源不可包含檔案或子目錄連結。');
    }
    if (!inside(home, current) || !samePath(await fsp.realpath(current), current)) throw error('INTAKE_LINK_REJECTED', '來源路徑包含無法核對的連結。');
    return { absolute: current, relativePath: displayPath(relative), stat: await regular(current) };
}

async function flacHeaderOk(file, size) {
    const handle = await fsp.open(file, 'r');
    try {
        const prefix = Buffer.alloc(42);
        if ((await handle.read(prefix, 0, prefix.length, 0)).bytesRead !== prefix.length || prefix.toString('ascii', 0, 4) !== 'fLaC' || (prefix[4] & 0x7f) !== 0 || prefix.readUIntBE(5, 3) !== 34 || !(prefix.readUIntBE(18, 3) >> 4)) return false;
        let offset = prefix.length, last = !!(prefix[4] & 0x80);
        for (let count = 0; !last && count < 128; count++) {
            const header = Buffer.alloc(4);
            if (offset + 4 > size || (await handle.read(header, 0, 4, offset)).bytesRead !== 4) return false;
            last = !!(header[0] & 0x80);
            offset += 4 + header.readUIntBE(1, 3);
        }
        const frame = Buffer.alloc(2);
        return last && offset + 2 <= size && (await handle.read(frame, 0, 2, offset)).bytesRead === 2 && frame[0] === 0xff && (frame[1] & 0xfe) === 0xf8;
    } finally { await handle.close(); }
}

async function verifyNonAudio(file, format) {
    const handle = await fsp.open(file, 'r');
    try {
        const prefix = Buffer.alloc(65536);
        const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
        const bytes = prefix.subarray(0, bytesRead);
        if (format === 'jpg' || format === 'jpeg') return bytesRead >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (format === 'png') return bytesRead >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.toString('ascii', 12, 16) === 'IHDR';
        if (format === 'webp') return bytesRead >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
        if (format === 'gif') return bytesRead >= 14 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
        if (format === 'avif') return bytesRead >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp' && /avif|avis/.test(bytes.toString('ascii', 8, 32));
        if (format === 'mid' || format === 'midi') return bytesRead >= 22 && bytes.toString('ascii', 0, 4) === 'MThd' && bytes.readUInt32BE(4) === 6 && bytes.toString('ascii', 14, 18) === 'MTrk';
        if (format === 'xml' || format === 'musicxml') return /<(?:score-partwise|score-timewise|opus)(?:\s|>)/.test(bytes.toString('utf8')) && !/<(?:html|body)\b/i.test(bytes.toString('utf8'));
        return false;
    } finally { await handle.close(); }
}

async function inspectSource(source, kind) {
    const extension = path.extname(source.absolute).slice(1).toLowerCase();
    if (['mp3', 'wav', 'stems'].includes(kind)) {
        const inspected = await inspectAudioFile(source.absolute);
        const format = inspected.format;
        // Providers occasionally answer the WAV download with a FLAC container. Never label it WAV.
        if (format === 'flac' && (extension === 'flac' || kind === 'wav' && extension === 'wav') &&
            browserIntakeDestination({ kind, format }) && await flacHeaderOk(source.absolute, sizeOf(source.stat))) return format;
        const matching = format === extension || format === 'aiff' && ['aif', 'aifc'].includes(extension);
        if (matching && browserIntakeDestination({ kind, format }) && inspected.validity !== 'damaged' &&
            (!['wav', 'mp3'].includes(format) || inspected.validity === 'valid') && format !== 'flac') return extension;
    } else if (browserIntakeDestination({ kind, format: extension }) && await verifyNonAudio(source.absolute, extension)) return extension;
    throw error('INTAKE_FORMAT_MISMATCH', '檔案內容與下載類型不符，原檔已保留。');
}

async function hash(file, expected) {
    const handle = await fsp.open(file, 'r');
    try {
        const opened = await handle.stat({ bigint: true });
        if (!unchanged(expected, opened)) throw error('INTAKE_SOURCE_CHANGED', '檔案仍在變動，這次沒有整理。');
        const digest = crypto.createHash('sha256');
        for await (const bytes of handle.createReadStream({ autoClose: false })) digest.update(bytes);
        if (!unchanged(opened, await regular(file)) || !unchanged(opened, await handle.stat({ bigint: true }))) throw error('INTAKE_SOURCE_CHANGED', '檔案仍在變動，這次沒有整理。');
        return digest.digest('hex');
    } finally { await handle.close(); }
}

async function optionalStat(file) {
    try { return await regular(file); } catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; }
}

async function storeVerified(source, directory, name, sha256) {
    const initial = path.join(directory, name);
    const ext = path.extname(name), base = path.basename(name, ext).slice(0, 150);
    let stage;
    let stageStat;
    try {
        for (let attempt = 0; attempt < 32; attempt++) {
            const target = attempt === 0 ? initial : path.join(directory, `${base} [${sha256.slice(0, 12)}${attempt > 1 ? `-${attempt}` : ''}]${ext}`);
            const existing = await optionalStat(target);
            if (existing) {
                if (existing.size === source.stat.size && await hash(target, existing) === sha256) return { target, status: 'skipped' };
                continue;
            }
            if (!stage) {
                const temporary = path.join(directory, `.intake-${crypto.randomUUID()}.tmp`);
                await fsp.copyFile(source.absolute, temporary, fs.constants.COPYFILE_EXCL);
                stage = temporary;
                stageStat = await regular(stage);
                if (stageStat.size !== source.stat.size || await hash(stage, stageStat) !== sha256 || !unchanged(source.stat, await regular(source.absolute))) {
                    throw error('INTAKE_COPY_UNVERIFIED', '複本比對失敗，原檔已保留。');
                }
            }
            try {
                // The temporary copy is already verified. A hard link publishes that copy exclusively and atomically.
                await fsp.link(stage, target);
                return { target, status: 'copied' };
            } catch (cause) {
                if (cause.code === 'EEXIST') continue;
                if (['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL'].includes(cause.code)) throw error('INTAKE_FILESYSTEM_UNSUPPORTED', '曲庫磁碟無法安全發佈整理複本。');
                throw cause;
            }
        }
        throw error('INTAKE_NAME_CONFLICT', '無法建立不覆寫的整理檔名。');
    } finally { if (stage) await fsp.unlink(stage).catch(() => {}); }
}

async function readManifest(file) {
    const stat = await optionalStat(file);
    if (!stat) return [];
    let value;
    try { value = JSON.parse(await fsp.readFile(file, 'utf8')); }
    catch { throw error('INTAKE_MANIFEST_INVALID', '整理索引無法讀取，未改寫原索引。'); }
    if (value?.schema !== BROWSER_INTAKE_SCHEMA || !Array.isArray(value.items)) throw error('INTAKE_MANIFEST_INVALID', '整理索引格式不正確，未改寫原索引。');
    return value.items;
}

export async function organizeBrowserIntake({ cfg = config(), files, browserDownloadDir = browserDownloadsBase(cfg), root = 'ai音樂', leaseWaitMs = 3_000 } = {}) {
    if (!safeName(root) || root.length > 80 || root === '.' || root === '..') throw error('INTAKE_BAD_ROOT', 'ACE 下載資料夾名稱不正確。');
    if (!Array.isArray(files) || !files.length || files.length > BROWSER_INTAKE_MAX_FILES) throw error('INTAKE_BAD_BATCH', '整理批次檔案數不正確。');
    return withLibraryWriteLease(cfg, async () => {
        const library = await ensureLibrary(cfg.downloadDir, root);
        const browserParent = path.resolve(browserDownloadDir);
        const canonicalBrowserParent = await fsp.realpath(browserParent).catch((cause) => { if (cause.code === 'ENOENT') return browserParent; throw cause; });
        const roots = [
            { lexical: path.resolve(cfg.downloadDir, root), canonical: library },
            { lexical: path.resolve(browserParent, root), canonical: path.join(canonicalBrowserParent, root), browser: true, library },
        ];
        const manifestFile = path.join(library, BROWSER_INTAKE_MANIFEST);
        const items = new Map((await readManifest(manifestFile)).filter(Boolean).map((item) => [JSON.stringify([item.taskId, item.key, item.relativePath]), item]));
        const results = [];
        let manifestChanged = false;
        for (const [index, item] of files.entries()) {
            const report = { index, ...(validBrowserIntakeReference(item ?? {}) ? { taskId: item.taskId, kind: item.kind } : {}) };
            try {
                if (!validBrowserIntakeReference(item ?? {}) || item.size != null && (!Number.isSafeInteger(item.size) || item.size <= 0)) throw error('INTAKE_BAD_RECORD', '下載紀錄不完整。');
                const source = await sourcePath(roots, item.path);
                if (!source.stat.size || item.size != null && item.size !== sizeOf(source.stat)) throw error('INTAKE_SIZE_MISMATCH', '檔案大小與已完成的下載紀錄不符。');
                const format = await inspectSource(source, item.kind);
                const bucket = browserIntakeDestination({ kind: item.kind, format });
                const category = path.join(library, bucket);
                await ensureDirectory(category);
                let directory = category;
                if (item.kind === 'stems') {
                    const label = source.relativePath.split('/')[0];
                    const title = safeName(label) ? label.slice(0, 75).replace(/[. ]+$/, '') : '';
                    directory = path.join(category, `${title ? title + ' ' : ''}[${idDigest(item.taskId).slice(0, 10)}]`);
                    await ensureDirectory(directory);
                }
                const originalExt = path.extname(source.absolute), name = path.basename(source.absolute, originalExt) + '.' + format;
                if (!safeName(name)) throw error('INTAKE_BAD_FILENAME', '下載的檔名無法安全整理。');
                const sha256 = await hash(source.absolute, source.stat);
                const { target, status } = await storeVerified(source, directory, name, sha256);
                const stat = await regular(target);
                const relativePath = displayPath(path.relative(library, target));
                const record = { taskId: item.taskId, key: item.key, kind: item.kind, format, relativePath, bytes: sizeOf(stat), sha256,
                    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), sourceRelativePath: source.relativePath };
                const recordKey = JSON.stringify([record.taskId, record.key, record.relativePath]);
                if (JSON.stringify(items.get(recordKey)) !== JSON.stringify(record)) {
                    items.set(recordKey, record);
                    manifestChanged = true;
                }
                results.push({ ...report, status, format, relativePath });
            } catch (cause) { results.push({ ...report, status: 'failed', ...safeError(cause) }); }
        }
        const copied = results.filter((result) => result.status === 'copied').length;
        const skipped = results.filter((result) => result.status === 'skipped').length;
        const failed = results.length - copied - skipped;
        try {
            if (manifestChanged) await writeJson(manifestFile, { schema: BROWSER_INTAKE_SCHEMA, updatedAt: new Date().toISOString(), items: [...items.values()] });
        } catch (cause) {
            return { ok: false, received: files.length, copied, skipped, failed, results, indexError: { ...safeError(cause), message: '已整理的複本已保留，但索引未更新。可再試一次。' } };
        }
        return { ok: failed === 0, received: files.length, copied, skipped, failed, results };
    }, { maxWaitMs: leaseWaitMs });
}
