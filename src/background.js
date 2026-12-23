// background.js — service worker（classic script）。
// 只做三件事：執行 chrome.downloads.download、等待下載完成並回報、更新 badge。
// 所有歌單抓取、命名、排程與進度計算都在 content script（content.js）完成，
// 這樣即使 service worker 被 Chrome 回收，也不會中斷整個批次工作。
'use strict';
importScripts('diagnostics.js', 'music-hub.js', 'auto-download-claims.js');

const DOWNLOAD_TIMEOUT_MS = 180000;
const pending = new Map(); // downloadId -> { done, wait, filename, adopted }
const activeDownloadRequests = new Map();
let lastCompletedId = null;
let dispatchAutoDownload;

// 命名爐改完檔名後通知所有分頁重新整理本機索引；沒有任何分頁在線時安靜略過。
async function broadcastToAceTabs(message) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch { return 0; }
  let sent = 0;
  for (const tab of tabs) {
    if (tab.id == null) continue;
    try {
      await chrome.tabs.sendMessage(tab.id, message);
      sent += 1;
    } catch { /* 沒有 content script 的分頁（chrome://、商店…）會丟錯，忽略 */ }
  }
  return sent;
}

// 送出下載前先登記「URL → 想要的相對路徑」，onDeterminingFilename 觸發時用它覆寫檔名。
// 這是 Chrome 擴充功能裡唯一保證能蓋過伺服器 Content-Disposition / URL 檔名的機制。
const namedQueue = new Map(); // url -> [{ filename, conflictAction }]
const namedById = new Map();
const filenameWaiters = new Map();
const FILENAME_WAIT_MS = 30000;

function queueName(url, filename, conflictAction) {
  const key = String(url || '');
  const list = namedQueue.get(key) || [];
  const entry = { filename, conflictAction, downloadId: null };
  list.push(entry);
  namedQueue.set(key, list);
  return entry;
}

function dropName(url, entry) {
  const key = String(url || '');
  const list = namedQueue.get(key);
  if (!list || !list.length) return;
  const index = list.indexOf(entry);
  if (index !== -1) list.splice(index, 1);
  if (!list.length) namedQueue.delete(key);
  if (entry && entry.downloadId != null && namedById.get(entry.downloadId) === entry) namedById.delete(entry.downloadId);
}

function resolveFilename(downloadId, entry, suggest) {
  if (entry) {
    namedById.delete(downloadId);
    // Entry identity is stable even when multiple songs share exactly the same URL.
    dropName(entry.url, entry);
    suggest({ filename: entry.filename, conflictAction: entry.conflictAction });
  } else suggest();
}

function releaseFilenameWaiter(downloadId, entry) {
  const waiter = filenameWaiters.get(downloadId);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  filenameWaiters.delete(downloadId);
  resolveFilename(downloadId, entry, waiter.suggest);
}

function bindName(downloadId, entry) {
  entry.downloadId = downloadId;
  namedById.set(downloadId, entry);
  releaseFilenameWaiter(downloadId, entry);
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const entry = namedById.get(item.id);
  if (entry) { resolveFilename(item.id, entry, suggest); return false; }
  if (!namedQueue.has(item.url) && !namedQueue.has(item.finalUrl)) { suggest(); return false; }
  // This event may precede downloads.download's callback. Wait for that exact ID;
  // URL ordering cannot identify a request when twins share an audio/cover URL.
  const timer = setTimeout(() => releaseFilenameWaiter(item.id, null), FILENAME_WAIT_MS);
  filenameWaiters.set(item.id, { suggest, timer });
  return true;
});

function respondLater(fn, sendResponse) {
  Promise.resolve()
    .then(fn)
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
  return true;
}

const R2_SIGNATURE_FIELDS = [
  'X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date',
  'X-Amz-Expires', 'X-Amz-Signature', 'X-Amz-SignedHeaders',
];
const R2_AUTH_FIELDS = new Set([...R2_SIGNATURE_FIELDS, 'X-Amz-Security-Token']);

function downloadSource(url) {
  try {
    const parsed = new URL(url);
    // R2 refreshes the signature while keeping the same object URL. Keep
    // application query parameters such as kind, v and versionId intact.
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && parsed.hostname.endsWith('.r2.cloudflarestorage.com') &&
        R2_SIGNATURE_FIELDS.every((field) => parsed.searchParams.getAll(field).length === 1)) {
      const base = parsed.origin + parsed.pathname;
      const query = parsed.search.slice(1).split('&')
        .filter((part) => !R2_AUTH_FIELDS.has(part.split('=', 1)[0])).join('&');
      return {
        key: base + (query ? '?' + query : '') + parsed.hash,
        signedPath: '^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\?',
      };
    }
  } catch (_) { /* An invalid URL is left to Chrome to reject. */ }
  return { key: url };
}

function downloadPathMatch(actual, filename) {
  actual = String(actual || '').replaceAll('\\', '/');
  if (/^[a-z]:\//i.test(actual) || actual.startsWith('//')) {
    actual = actual.toLowerCase();
    filename = filename.toLowerCase();
  }
  const tail = '/' + filename;
  if (actual.endsWith(tail)) return 'exact';
  if (actual.replace(/ \([1-9]\d*\)(?=\.[^./]+$|$)/, '').endsWith(tail)) return 'uniquified';
  return '';
}

function searchDownloads(query) {
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new Error('無法查詢 Chrome 下載紀錄'));
    const timer = setTimeout(unavailable, 15000);
    try {
      chrome.downloads.search(query, (records) => {
        clearTimeout(timer);
        if (chrome.runtime.lastError || !Array.isArray(records)) unavailable();
        else resolve(records);
      });
    } catch (_) {
      clearTimeout(timer);
      unavailable();
    }
  });
}

async function findPriorDownload(url, source, filename) {
  const order = { orderBy: ['-startTime'], limit: 0 };
  const records = source.signedPath
    ? (await Promise.all([
        searchDownloads({ ...order, urlRegex: source.signedPath }),
        searchDownloads({ ...order, finalUrlRegex: source.signedPath }),
      ])).flat()
    : await searchDownloads({ ...order, url });
  const matches = records.filter((record) =>
    Number.isSafeInteger(record?.id) && record.id >= 0 &&
    record.byExtensionId === chrome.runtime.id &&
    (downloadSource(record.url).key === source.key ||
      source.signedPath && downloadSource(record.finalUrl).key === source.key) &&
    downloadPathMatch(record.filename, filename));
  const complete = matches.filter((record) => record.state === 'complete' && record.exists === true && record.fileSize > 0);
  return complete.find((record) => downloadPathMatch(record.filename, filename) === 'exact') ??
    complete[0] ?? matches.find((record) => record.state === 'in_progress');
}

function uncertainDownload(error) {
  return { ok: false, error, noFallback: true };
}

function interruptedDownload(reason, adopted) {
  const error = reason || '下載中斷';
  return adopted || /^(USER_|FILE_)/.test(error) ? uncertainDownload(error) : { ok: false, error };
}

function completedDownload(record, filename, duplicateSkipped = false) {
  const actual = record?.filename || '';
  if (!actual) return uncertainDownload('Chrome 回報下載完成，但無法確認檔案路徑');
  return {
    ok: true,
    downloadId: record.id,
    absolute: actual,
    bytes: Math.max(0, record.fileSize || 0),
    mismatch: downloadPathMatch(actual, filename) !== 'exact',
    actualPath: actual,
    desiredPath: filename,
    ...(duplicateSkipped ? { duplicateSkipped: true } : {}),
  };
}

function joinedDownload(result, filename) {
  if (!result.ok) return { ...result, noFallback: true };
  const match = downloadPathMatch(result.absolute, filename);
  if (!match) return uncertainDownload('既有下載的實際路徑已變更');
  return { ...result, desiredPath: filename, mismatch: match !== 'exact', duplicateSkipped: true };
}

function readDownloadOutcome(id, item, completedEvent = false) {
  void searchDownloads({ id }).then((records) => {
    if (pending.get(id) !== item) return;
    const record = records.find((entry) => entry?.id === id);
    if (completedEvent || record?.state === 'complete') {
      const result = item.adopted && !downloadPathMatch(record?.filename, item.filename)
        ? uncertainDownload('既有下載的實際路徑已變更')
        : completedDownload(record, item.filename, item.adopted);
      item.done(result);
      if (result.ok) {
        lastCompletedId = id;
        notifyLocalFilesChanged();
      }
    } else if (record?.state === 'interrupted') {
      item.done(interruptedDownload(record.error, item.adopted));
    }
  }, () => {
    if (completedEvent && pending.get(id) === item) item.done(uncertainDownload('無法確認 Chrome 的下載結果'));
  });
}

function transferDownload(url, filename, conflictAction, prior = null) {
  const watched = prior && pending.get(prior.id);
  if (watched) return watched.wait().then((result) => joinedDownload(result, filename));
  const result = new Promise((resolve) => {
    let settled = false;
    let id = prior?.id ?? null;
    let nameEntry = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (id != null) pending.delete(id);
      if (nameEntry) dropName(url, nameEntry);
      if (id != null) releaseFilenameWaiter(id, null);
      resolve(result);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      if (id != null && !prior) {
        try {
          chrome.downloads.cancel(id);
        } catch (_) {
          /* ignore */
        }
      }
      finish(uncertainDownload('下載逾時（' + Math.round(DOWNLOAD_TIMEOUT_MS / 1000) + ' 秒）'));
    }, DOWNLOAD_TIMEOUT_MS);

    if (prior) {
      const item = { done: finish, wait: () => result, filename, adopted: true };
      pending.set(id, item);
      readDownloadOutcome(id, item);
      return;
    }
    nameEntry = queueName(url, filename, conflictAction);
    nameEntry.url = url;
    try {
      chrome.downloads.download({ url, filename, conflictAction, saveAs: false }, (downloadId) => {
        const lastError = chrome.runtime.lastError;
        if (lastError || downloadId == null || downloadId < 0) {
          dropName(url, nameEntry);
          finish({ ok: false, error: lastError ? lastError.message : '無法開始下載' });
          return;
        }
        if (settled) {
          releaseFilenameWaiter(downloadId, null);
          try { chrome.downloads.cancel(downloadId); } catch (_) { /* timed-out request must not revive */ }
          return;
        }
        id = downloadId;
        const item = { done: finish, wait: () => result, filename, adopted: false };
        pending.set(id, item);
        bindName(id, nameEntry);
        // A fast download may have finished before Chrome returned its ID.
        readDownloadOutcome(id, item);
      });
    } catch (err) {
      finish({ ok: false, error: String((err && err.message) || err) });
    }
  });
  return result;
}

async function startDownload(msg) {
  const url = String(msg.url || '');
  if (!/^(https?:|data:|blob:)/i.test(url)) return { ok: false, error: '不支援的 URL 類型' };
  const filename = String(msg.filename || '').trim();
  if (!filename || filename.startsWith('/') || /^[a-zA-Z]:/.test(filename) || filename.includes('\\') ||
      filename.split('/').some((part) => part === '.' || part === '..' || part === '')) {
    return { ok: false, error: '檔名不合法' };
  }
  const conflictAction = msg.conflictAction === 'overwrite' ? 'overwrite' : 'uniquify';
  if (conflictAction === 'overwrite' || /^(data|blob):/i.test(url)) return transferDownload(url, filename, conflictAction);

  const source = downloadSource(url);
  const destination = /windows/i.test(navigator.userAgent) ? filename.toLowerCase() : filename;
  const revisedStem = typeof msg.revisedStem === 'string' && msg.revisedStem.length <= 131072 ? msg.revisedStem : '';
  const key = JSON.stringify([source.key, destination, revisedStem]);
  const active = activeDownloadRequests.get(key);
  if (active) return joinedDownload(await active, filename);
  const request = (async () => {
    // A distinct automatic stem revision can replace the data behind an unchanged URL.
    // Its durable claim was saved before dispatch, so content won't retry it on an unknown result.
    if (revisedStem) return transferDownload(url, filename, conflictAction);
    let prior;
    try {
      prior = await findPriorDownload(url, source, filename);
    } catch (error) {
      return uncertainDownload(error.message);
    }
    if (prior?.state === 'complete') return completedDownload(prior, filename, true);
    if (prior?.paused) return uncertainDownload('這個檔案在 Chrome 的下載已暫停');
    return transferDownload(url, filename, conflictAction, prior);
  })();
  activeDownloadRequests.set(key, request);
  try {
    return await request;
  } finally {
    activeDownloadRequests.delete(key);
  }
}

let localFilesChangedTimer = 0;
let historyExportPromise = null;
let lastIndexHistoryExport = 0;
let lastBrowserStateContent = '';
function exportHistoryForIndex() {
  if (historyExportPromise) return historyExportPromise;
  if (Date.now() - lastIndexHistoryExport < 1000) return Promise.resolve();
  historyExportPromise = (async () => {
    await exportHistoryToHost();
    const stored = await chrome.storage.local.get('aceHistory');
    const content = JSON.stringify(stored.aceHistory || {});
    if (stored.aceHistory && typeof stored.aceHistory === 'object' && content !== lastBrowserStateContent) {
      await hostRequest({ cmd: 'export', name: 'browser-download-state', data: { savedAt: Date.now(), history: stored.aceHistory } }, 15000);
      lastBrowserStateContent = content;
    }
    lastIndexHistoryExport = Date.now();
  })().finally(() => { historyExportPromise = null; });
  return historyExportPromise;
}
function notifyLocalFilesChanged() {
  clearTimeout(localFilesChangedTimer);
  localFilesChangedTimer = setTimeout(async () => {
    localFilesChangedTimer = 0;
    await exportHistoryForIndex().catch(() => {});
    chrome.tabs.query({ url: ['https://acemusic.ai/*', 'https://www.acemusic.ai/*'] }, (tabs) => {
      if (chrome.runtime.lastError) return;
      const message = { type: 'ACE_LOCAL_FILES_CHANGED', at: Date.now() };
      for (const tab of tabs || []) {
        if (tab.id == null) continue;
        chrome.tabs.sendMessage(tab.id, message, () => { void chrome.runtime.lastError; });
      }
    });
  }, 200);
}

chrome.downloads.onChanged.addListener((delta) => {
  const item = pending.get(delta.id);
  if (!item) return;
  const state = delta.state && delta.state.current;
  if (state === 'complete') {
    readDownloadOutcome(delta.id, item, true);
  } else if (state === 'interrupted') {
    item.done(interruptedDownload(delta.error?.current, item.adopted));
  } else if (delta.error && delta.error.current) {
    item.done(interruptedDownload(delta.error.current, item.adopted));
  }
});


/* ------------------------------------------------------------------ *
 * Native messaging：本機整理工具（檔案移動/改名）與 Agent 狀態匯出
 * ------------------------------------------------------------------ */
const HOST_NAME = 'com.acemusic.batchdownloader';
let nativePort = null;
let nativeSeq = 0;
const nativePending = new Map();

function getNativePort() {
    if (nativePort) return nativePort;
    nativePort = chrome.runtime.connectNative(HOST_NAME);
    nativePort.onMessage.addListener((message) => {
        const entry = message && message.reqId != null ? nativePending.get(message.reqId) : null;
        if (entry) {
            nativePending.delete(message.reqId);
            clearTimeout(entry.timer);
            entry.resolve(message);
        }
    });
    nativePort.onDisconnect.addListener(() => {
        const lastError = chrome.runtime.lastError;
        const message = lastError ? lastError.message : '本機工具連線中斷';
        for (const [, entry] of nativePending) {
            clearTimeout(entry.timer);
            entry.reject(new Error(message));
        }
        nativePending.clear();
        nativePort = null;
    });
    return nativePort;
}

function hostRequest(payload, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        let port;
        try {
            port = getNativePort();
        } catch (err) {
            reject(Object.assign(new Error('本機工具未安裝或無法啟動：' + err.message), { notSubmitted: true }));
            return;
        }
        const reqId = ++nativeSeq;
        const timer = setTimeout(() => {
            nativePending.delete(reqId);
            reject(new Error('本機工具逾時'));
        }, timeoutMs);
        nativePending.set(reqId, { resolve, reject, timer });
        try {
            port.postMessage({ reqId, ...payload });
        } catch (err) {
            clearTimeout(timer);
            nativePending.delete(reqId);
            reject(Object.assign(new Error(err?.message || '本機工具無法接收請求'), { notSubmitted: true }));
        }
    });
}

const BROWSER_INTAKE_BATCH_SIZE = 200;
const BROWSER_INTAKE_KINDS = new Set(['mp3', 'wav', 'stems', 'cover', 'midi', 'musicxml']);
const INTAKE_QUEUE_KEY = 'aceBrowserIntakeQueueV1';
const INTAKE_QUEUE_LIMIT = 2000;
const INTAKE_QUEUE_CHAR_LIMIT = 512 * 1024;
const INTAKE_RETRY_SIZE = 40;
const INTAKE_AUTO_KEY = 'aceBrowserIntakeAutoV1';
const INTAKE_AUTO_ALARM = 'ace-browser-intake-auto';
const INTAKE_AUTO_SIZE = 12;
const INTAKE_AUTO_DELAYS = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000];
let intakeMutation = Promise.resolve();
let intakeBusy = false;
let autoIntakeMutation = Promise.resolve();
let autoIntakeRunning = false;

function foregroundIntakeActivity() { return nativePending.size > 0 || pending.size > 0 || activeDownloadRequests.size > 0; }

function intakePathKey(value) {
  if (typeof value !== 'string' || value.length > 32767 || !/^[a-z]:[\\/]/i.test(value) || /[\x00-\x1f]/.test(value) || value.slice(2).includes(':')) return '';
  const normalized = value.replaceAll('/', '\\').toLowerCase();
  return normalized.slice(3).split('\\').some((part) => !part || part === '.' || part === '..') ? '' : normalized;
}

function intakeToken(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\x00-\x1f]/.test(value);
}

function lookupBrowserDownload(id) {
  return new Promise((resolve) => {
    try {
      chrome.downloads.search({ id }, (records) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(records?.find((record) => record.id === id) || null);
      });
    } catch (_) { resolve(null); }
  });
}

function isOwnCompletedDownload(record) {
  return record?.state === 'complete' && record.byExtensionId === chrome.runtime.id && !!intakePathKey(record.filename);
}

function intakeRoot(value) {
  return typeof value === 'string' && value.length <= 80 && !!value.trim() && !/[\\/:*?"<>|\x00-\x1f]/.test(value) && !/^\.+$/.test(value);
}

function intakeDownloadId(id) { return Number.isSafeInteger(id) && id >= 0; }

function intakeFile(item) {
  return !!intakePathKey(item?.path) && intakeToken(item.taskId) && intakeToken(item.key) && BROWSER_INTAKE_KINDS.has(item.kind);
}

function intakeQueueId({ root, downloadId }) { return `${root.toLowerCase()}\u0000${downloadId}`; }

function matchesIntakeRoot(entry, root) { return !root || entry.root.toLowerCase() === root.toLowerCase(); }

function intakeCounts(entries, root) {
  const counts = { pending: 0, unknown: 0, failed: 0 };
  for (const entry of entries.values()) if (matchesIntakeRoot(entry, root)) counts[entry.status]++;
  return counts;
}

async function readIntakeQueue() {
  const value = (await chrome.storage.local.get([INTAKE_QUEUE_KEY]))[INTAKE_QUEUE_KEY];
  if (value === undefined) return new Map();
  if (value?.version !== 1 || !Array.isArray(value.entries) || value.entries.length > INTAKE_QUEUE_LIMIT || JSON.stringify(value).length > INTAKE_QUEUE_CHAR_LIMIT) {
    throw new Error('待整理清單格式不正確');
  }
  const entries = new Map();
  for (const entry of value.entries) {
    if (!intakeRoot(entry?.root) || !intakeDownloadId(entry.downloadId) || !intakePathKey(entry.originPath) ||
        !(entry.startedAt === null || typeof entry.startedAt === 'string' && entry.startedAt.length <= 50) ||
        !intakeFile(entry.file) || (entry.file.size !== undefined && (!Number.isSafeInteger(entry.file.size) || entry.file.size <= 0)) ||
        !['pending', 'unknown', 'failed'].includes(entry.status) || Object.keys(entry.file).some((key) => !['path', 'taskId', 'kind', 'key', 'size'].includes(key)) ||
        (entry.code !== undefined && (typeof entry.code !== 'string' || !/^[A-Z0-9_]{1,80}$/.test(entry.code))) ||
        Object.keys(entry).some((key) => !['root', 'downloadId', 'originPath', 'startedAt', 'file', 'status', 'code'].includes(key))) {
      throw new Error('待整理清單含不正確的檔案紀錄');
    }
    const id = intakeQueueId(entry);
    if (entries.has(id)) throw new Error('待整理清單含重複的檔案紀錄');
    entries.set(id, entry);
  }
  return entries;
}

function updateIntakeQueue(update) {
  const mutation = intakeMutation.then(async () => {
    const entries = await readIntakeQueue();
    const value = update(entries);
    let chars = JSON.stringify({ version: 1, entries: [...entries.values()] }).length;
    for (const [id, entry] of entries) {
      if (entries.size <= INTAKE_QUEUE_LIMIT && chars <= INTAKE_QUEUE_CHAR_LIMIT) break;
      if (entry.status === 'failed') {
        chars -= JSON.stringify(entry).length + 1;
        entries.delete(id);
      }
    }
    if (entries.size > INTAKE_QUEUE_LIMIT || chars > INTAKE_QUEUE_CHAR_LIMIT) {
      throw Object.assign(new Error('待整理清單已滿，請先補整理現有批次'), { code: 'INTAKE_QUEUE_FULL' });
    }
    await chrome.storage.local.set({ [INTAKE_QUEUE_KEY]: { version: 1, entries: [...entries.values()] } });
    syncAutoIntake().catch(() => {});
    return value;
  });
  intakeMutation = mutation.catch(() => {});
  return mutation;
}

async function readAutoIntake() {
  const value = (await chrome.storage.local.get([INTAKE_AUTO_KEY]))[INTAKE_AUTO_KEY];
  const attempt = Number.isSafeInteger(value?.attempt) && value.attempt > 0 ? Math.min(value.attempt, INTAKE_AUTO_DELAYS.length - 1) : 0;
  return { enabled: value?.enabled !== false, attempt,
    nextAt: Number.isSafeInteger(value?.nextAt) && value.nextAt > 0 ? value.nextAt : null,
    blocked: value?.blocked === 'HOST_UPGRADE_REQUIRED' ? value.blocked : null };
}

function withAutoIntakeMutation(work) {
  const mutation = autoIntakeMutation.then(work);
  autoIntakeMutation = mutation.catch(() => {});
  return mutation;
}

async function setAutoIntakeAlarm(nextAt) {
  const alarm = await chrome.alarms.get(INTAKE_AUTO_ALARM);
  if (!nextAt) {
    if (alarm) await chrome.alarms.clear(INTAKE_AUTO_ALARM);
  } else if (!alarm || alarm.scheduledTime < nextAt - 1000 || alarm.scheduledTime > nextAt + INTAKE_AUTO_DELAYS[0]) {
    // A cold worker may start because a due one-shot already disappeared from Chrome's alarm store.
    // Restore a fallback wake without advancing the persisted deadline and invalidating that event.
    await chrome.alarms.create(INTAKE_AUTO_ALARM, { when: nextAt > Date.now() ? nextAt : Date.now() + INTAKE_AUTO_DELAYS[0] });
  }
}

function syncAutoIntake({ enabled, wakeBlocked = false, result, elapsedAlarm = false, restoreOverdue = false, booting = false } = {}) {
  return withAutoIntakeMutation(async () => {
    const before = await readAutoIntake();
    const state = { ...before };
    if (typeof enabled === 'boolean') state.enabled = enabled;
    if (wakeBlocked || enabled === true) state.blocked = null;

    // A polling/queue change cannot change the deadline while a native submission is in flight.
    if (state.enabled && (intakeBusy || autoIntakeRunning) && enabled === undefined && !elapsedAlarm) return;
    const queue = await readIntakeQueue();
    const hasPending = [...queue.values()].some((entry) => entry.status === 'pending');
    if (result === 'HOST_UPGRADE_REQUIRED') state.blocked = result;

    if (!state.enabled || !hasPending || state.blocked) {
      state.nextAt = null;
      state.attempt = 0;
    } else if (elapsedAlarm) {
      if (result === 'LIBRARY_BUSY' || result === 'HOST_UNAVAILABLE') {
        state.attempt = Math.min(state.attempt + 1, INTAKE_AUTO_DELAYS.length - 1);
      } else if (result !== 'INTAKE_BUSY') state.attempt = 0;
      // Foreground activity needs a quiet gap, but is not evidence the host is offline.
      const delay = result === 'INTAKE_BUSY' ? INTAKE_AUTO_DELAYS[0] : INTAKE_AUTO_DELAYS[state.attempt];
      state.nextAt = Date.now() + delay;
    } else if (!state.nextAt) {
      state.nextAt = Date.now() + INTAKE_AUTO_DELAYS[state.attempt];
    } else if (booting && state.nextAt <= Date.now()) {
      // onAlarm owns a due deadline when Chrome woke this worker to deliver it.
      return;
    } else if (restoreOverdue && state.nextAt <= Date.now() && !(await chrome.alarms.get(INTAKE_AUTO_ALARM))) {
      // A restart can clear an overdue alarm. Restore just one future attempt.
      state.nextAt = Date.now() + INTAKE_AUTO_DELAYS[0];
    }
    if (Object.keys(state).some((key) => state[key] !== before[key])) await chrome.storage.local.set({ [INTAKE_AUTO_KEY]: state });
    await setAutoIntakeAlarm(state.nextAt);
  });
}

async function intakeAutoStatus(root) {
  const [queue, auto] = await Promise.all([readIntakeQueue(), readAutoIntake()]);
  return { ok: true, ...intakeCounts(queue, root), autoEnabled: auto.enabled, nextAt: auto.nextAt,
    blocked: auto.blocked, autoRunning: autoIntakeRunning };
}

async function runAutoIntake() {
  if (autoIntakeRunning) return;
  autoIntakeRunning = true;
  let elapsedAlarm = false;
  let result;
  try {
    const state = await autoIntakeMutation.then(readAutoIntake);
    if (!state.enabled || state.blocked || state.nextAt === null || state.nextAt > Date.now()) return;
    elapsedAlarm = true;
    if (intakeBusy || foregroundIntakeActivity()) {
      result = 'INTAKE_BUSY';
      return;
    }
    const queue = await readIntakeQueue();
    const waiting = [...queue.values()].filter((entry) => entry.status === 'pending');
    const root = waiting[0]?.root;
    const ids = waiting.filter((entry) => matchesIntakeRoot(entry, root)).slice(0, INTAKE_AUTO_SIZE).map(intakeQueueId);
    if (!ids.length) return;
    const indices = new Map(ids.map((id, index) => [id, index]));
    result = (await sendQueuedIntake(ids, indices, false, true)).code;
  } finally {
    autoIntakeRunning = false;
    await syncAutoIntake({ result, elapsedAlarm });
  }
}

function intakeStartedAt(record) { return typeof record?.startTime === 'string' && record.startTime.length <= 50 ? record.startTime : null; }

function intakeReportedSize(record) { return Number.isSafeInteger(record.fileSize) && record.fileSize > 0 ? record.fileSize : null; }

function sameIntakeIdentity(previous, current) {
  return previous.originPath === current.originPath && previous.startedAt === current.startedAt &&
    intakePathKey(previous.file.path) === intakePathKey(current.file.path) &&
    previous.file.taskId === current.file.taskId && previous.file.kind === current.file.kind && previous.file.key === current.file.key &&
    (previous.file.size === undefined || current.file.size === undefined || previous.file.size === current.file.size);
}

async function stillVerifiedIntake(entry) {
  const record = await lookupBrowserDownload(entry.downloadId);
  if (!isOwnCompletedDownload(record) || intakePathKey(record.filename) !== entry.originPath || intakeStartedAt(record) !== entry.startedAt) return false;
  const size = intakeReportedSize(record);
  if (size !== null && entry.file.size !== undefined && size !== entry.file.size) return false;
  return record.exists !== false || intakePathKey(entry.file.path) !== entry.originPath;
}

function intakeReport(received, results) {
  const counts = { copied: 0, skipped: 0, failed: 0 };
  for (const item of results) counts[item.status]++;
  return { received, ...counts, results };
}

function nativeIntakeResults(response, count) {
  const data = response?.data;
  if (!response?.ok || data?.indexError || data?.received !== count || !Array.isArray(data.results) || data.results.length !== count) return null;
  const indices = new Set();
  for (const item of data.results) {
    if (!Number.isSafeInteger(item?.index) || item.index < 0 || item.index >= count || indices.has(item.index) || !['copied', 'skipped', 'failed'].includes(item.status)) return null;
    indices.add(item.index);
  }
  const observed = intakeReport(count, data.results);
  return ['copied', 'skipped', 'failed'].every((key) => observed[key] === data[key]) ? data.results : null;
}

async function sendQueuedIntake(candidateIds, indices, allowUnknown = false, alarmDriven = false) {
  if (!candidateIds.length) return { results: [] };
  if (intakeBusy) return { results: [], code: 'INTAKE_BUSY', error: '本機工具正在整理另一批檔案' };
  intakeBusy = true;
  const results = [];
  const verified = [];
  const missing = [];
  try {
    if (!allowUnknown && (await readAutoIntake()).blocked) {
      return { results, code: 'HOST_UPGRADE_REQUIRED', error: '本機整理工具版本較舊，請更新後再補整理' };
    }
    const queue = await readIntakeQueue();
    for (const id of candidateIds) {
      const entry = queue.get(id);
      if (!entry || entry.status !== 'pending' && !(allowUnknown && entry.status === 'unknown')) continue;
      if (await stillVerifiedIntake(entry)) verified.push(entry);
      else {
        missing.push(entry);
        results.push({ index: indices.get(id), kind: entry.file.kind, code: 'UNVERIFIED_DOWNLOAD', status: 'failed' });
      }
    }
    if (missing.length) await updateIntakeQueue((current) => {
      for (const entry of missing) current.set(intakeQueueId(entry), { ...entry, status: 'failed', code: 'UNVERIFIED_DOWNLOAD' });
    });
    if (!verified.length) return { results };

    if (alarmDriven && foregroundIntakeActivity()) return { results, code: 'INTAKE_BUSY' };
    let hello;
    try { hello = await hostRequest({ cmd: 'ping' }, 8000); } catch (_) { /* No file request has been submitted. */ }
    if (!hello?.ok) return { results, code: 'HOST_UNAVAILABLE', error: '連不上本機整理工具，已保留待整理清單' };
    const submit = async () => {
      if (alarmDriven && !(await readAutoIntake()).enabled) return;
      if (alarmDriven && foregroundIntakeActivity()) return { deferred: true };
      // Record uncertainty before IPC so worker shutdown cannot leave an in-flight item marked safe for automatic replay.
      await updateIntakeQueue((current) => {
        for (const entry of verified) current.set(intakeQueueId(entry), { ...entry, status: 'unknown' });
      });
      const done = hostRequest({ cmd: 'browser-intake', root: verified[0].root, files: verified.map((entry) => entry.file) }, 240000)
        .then((response) => ({ response }), (error) => ({ notSubmitted: error?.notSubmitted === true }));
      return { done };
    };
    // Serialize the enabled check and dispatch with the switch, then release it while the host works.
    const dispatched = await (alarmDriven ? withAutoIntakeMutation(submit) : submit());
    if (!dispatched) return { results, code: 'INTAKE_AUTO_PAUSED' };
    if (dispatched.deferred) return { results, code: 'INTAKE_BUSY' };
    const { response, notSubmitted } = await dispatched.done;

    const oldHost = /unknown cmd|未知指令/i.test(String(response?.error || ''));
    const libraryBusy = response?.data?.code === 'LIBRARY_BUSY' && response.data?.retryable === true;
    if (oldHost || libraryBusy || notSubmitted) {
      await updateIntakeQueue((current) => {
        for (const entry of verified) current.set(intakeQueueId(entry), entry);
      });
      if (oldHost) return { results, code: 'HOST_UPGRADE_REQUIRED', error: '本機整理工具版本較舊，請更新後再補整理' };
      if (libraryBusy) return { results, code: 'LIBRARY_BUSY', error: '本機曲庫正在使用，已保留待整理清單' };
      return { results, code: 'HOST_UNAVAILABLE', error: '連不上本機整理工具，已保留待整理清單' };
    }
    const nativeResults = nativeIntakeResults(response, verified.length);
    if (!nativeResults) return { results, code: 'HOST_NO_INTAKE_REPORT', error: '本批整理結果未確認，可手動補整理' };

    const moveKeys = [];
    await updateIntakeQueue((current) => {
      for (const item of nativeResults) {
        const entry = verified[item.index];
        const id = intakeQueueId(entry);
        results.push({ ...item, index: indices.get(id) });
        if (item.status === 'failed') {
          const code = typeof item.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(item.code) ? item.code : 'INTAKE_FAILED';
          current.set(id, { ...entry, status: 'failed', code });
        } else {
          current.delete(id);
          moveKeys.push(intakeMoveKey(entry.downloadId));
        }
      }
    });
    try { if (chrome.storage.session && moveKeys.length) await chrome.storage.session.remove(moveKeys); } catch (_) { /* The new index is already committed. */ }
    return { results };
  } finally {
    intakeBusy = false;
  }
}

function withIntakeStorageReply(work) {
  return work().catch((error) => ({ ok: false, code: error.code === 'INTAKE_QUEUE_FULL' ? error.code : 'INTAKE_QUEUE_UNAVAILABLE',
    error: error.code === 'INTAKE_QUEUE_FULL' ? error.message : '無法讀寫待整理清單，請檢查 Chrome 擴充功能儲存空間' }));
}

function intakeMoveKey(id) { return `aceIntakeMove:${id}`; }

async function moveAndRecordDownload(msg) {
  const result = await hostRequest({ cmd: 'move', moves: msg.moves || [] }, 90000);
  if (!result?.ok || !Number.isSafeInteger(msg.downloadId) || msg.downloadId < 0 || msg.moves?.length !== 1 || !chrome.storage.session) return result;
  const record = await lookupBrowserDownload(msg.downloadId);
  if (!isOwnCompletedDownload(record) || intakePathKey(record.filename) !== intakePathKey(msg.moves[0].from)) return result;
  const from = intakePathKey(record.filename);
  const change = [...(result.moved || []), ...(result.deduped || [])].find((item) => intakePathKey(item?.from) === from && intakePathKey(item?.to));
  if (change) {
    try { await chrome.storage.session.set({ [intakeMoveKey(msg.downloadId)]: { from, to: intakePathKey(change.to) } }); }
    catch (_) { /* The browser completion remains available even if its rename proof cannot be saved. */ }
  }
  return result;
}

async function organizeBrowserIntake(msg, sender) {
  if (sender?.id !== chrome.runtime.id) return { ok: false, error: '不接受非本擴充功能的整理請求' };
  const { files, root } = msg;
  if (!Array.isArray(files) || !files.length || files.length > BROWSER_INTAKE_BATCH_SIZE || !intakeRoot(root)) {
    return { ok: false, error: '批次整理資料格式不正確' };
  }

  const accepted = [];
  const rejected = [];
  const seen = new Set();
  const storage = chrome.storage.session;
  const moveKeys = files.filter((item) => intakeDownloadId(item?.downloadId)).map((item) => intakeMoveKey(item.downloadId));
  let moves = {};
  try { if (storage && moveKeys.length) moves = await storage.get(moveKeys); } catch (_) { /* Only exact Chrome paths will be accepted. */ }

  for (const [index, item] of files.entries()) {
    const pathKey = intakePathKey(item?.path);
    if (!intakeFile(item) || !intakeDownloadId(item.downloadId)) {
      rejected.push({ index, status: 'failed', code: 'INVALID_COMPLETION' });
      continue;
    }
    if (seen.has(item.downloadId)) {
      rejected.push({ index, status: 'skipped', code: 'DUPLICATE_COMPLETION' });
      continue;
    }
    const record = await lookupBrowserDownload(item.downloadId);
    const original = intakePathKey(record?.filename);
    const move = moves[intakeMoveKey(item.downloadId)];
    const isRenamed = original && move?.from === original && move.to === pathKey;
    if (!isOwnCompletedDownload(record) || (original !== pathKey && !isRenamed) || (record?.exists === false && !isRenamed)) {
      rejected.push({ index, status: 'failed', kind: item.kind, code: 'UNVERIFIED_DOWNLOAD' });
      continue;
    }
    seen.add(item.downloadId);
    const size = intakeReportedSize(record);
    accepted.push({ index, entry: { root, downloadId: item.downloadId, originPath: original, startedAt: intakeStartedAt(record), status: 'pending', file: {
      path: isRenamed ? item.path : record.filename,
      taskId: item.taskId,
      kind: item.kind,
      key: item.key,
      ...(size !== null ? { size } : {}),
    } } });
  }

  const indices = new Map();
  if (accepted.length) await updateIntakeQueue((queue) => {
    for (const { index, entry } of accepted) {
      const id = intakeQueueId(entry);
      const prior = queue.get(id);
      if (prior && !sameIntakeIdentity(prior, entry)) {
        rejected.push({ index, kind: entry.file.kind, status: 'failed', code: 'INTAKE_IDENTITY_CONFLICT' });
        continue;
      }
      if (!prior) queue.set(id, entry);
      if (prior?.status === 'failed') rejected.push({ index, kind: entry.file.kind, status: 'failed', code: prior.code || 'INTAKE_FAILED' });
      else indices.set(id, index);
    }
  });

  const attempted = msg.enqueueOnly === true ? { results: [] } : await sendQueuedIntake([...indices.keys()], indices);
  if (msg.enqueueOnly !== true) await syncAutoIntake({ result: attempted.code }).catch(() => {});
  const totals = intakeCounts(await readIntakeQueue(), root);
  const report = intakeReport(files.length, [...rejected, ...attempted.results]);
  const complete = report.results.length === files.length;
  if (attempted.code) return { ok: false, ...totals, code: attempted.code, error: attempted.error, ...(report.results.length ? { data: report } : {}) };
  if (!complete) return { ok: msg.enqueueOnly === true, ...totals, ...(msg.enqueueOnly === true ? { queued: true } : { code: 'INTAKE_REVIEW_REQUIRED' }), ...(report.results.length ? { data: report } : {}) };
  return { ok: report.failed === 0, ...totals, data: report };
}

async function retryBrowserIntake(msg) {
  const { root, downloadIds } = msg;
  const queue = await readIntakeQueue();
  const indices = new Map();
  const pendingOnly = msg.pendingOnly === true;
  if (pendingOnly) {
    if (!intakeRoot(root) || !Array.isArray(downloadIds) || !downloadIds.length || downloadIds.length > INTAKE_RETRY_SIZE ||
        !downloadIds.every(intakeDownloadId) || new Set(downloadIds).size !== downloadIds.length) {
      return { ok: false, error: '待整理的下載編號不正確' };
    }
    downloadIds.forEach((downloadId, index) => indices.set(intakeQueueId({ root, downloadId }), index));
  } else {
    const available = [...queue.values()].filter((entry) => matchesIntakeRoot(entry, root) && ['pending', 'unknown'].includes(entry.status));
    const rootOfBatch = available[0]?.root;
    available.filter((entry) => matchesIntakeRoot(entry, rootOfBatch)).slice(0, INTAKE_RETRY_SIZE)
      .forEach((entry, index) => indices.set(intakeQueueId(entry), index));
  }
  const attempted = await sendQueuedIntake([...indices.keys()], indices, !pendingOnly);
  await syncAutoIntake({ result: attempted.code, wakeBlocked: !pendingOnly && attempted.code !== 'INTAKE_BUSY' }).catch(() => {});
  const totals = intakeCounts(await readIntakeQueue(), root);
  const report = intakeReport(indices.size, attempted.results);
  return { ok: !attempted.code && report.failed === 0, ...totals,
    ...(attempted.code ? { code: attempted.code, error: attempted.error } : {}),
    ...(report.results.length ? { data: report } : {}) };
}

const PAGE_EXPORT_NAMES = new Set(['page-songs', 'page-unavailable', 'page-events', 'page-favorites']);

async function exportSessionToHost() {
    const cookies = await chrome.cookies.getAll({ domain: 'acemusic.ai' });
    if (!cookies || !cookies.length) throw new Error('找不到 acemusic.ai 的 Cookie（請先登入）');
    const cookie = cookies.map((item) => item.name + '=' + item.value).join('; ');
    const now = Date.now();
    return hostRequest({
        cmd: 'export',
        name: 'session',
        data: {
            cookie,
            savedAt: now,
            ua: navigator.userAgent,
            cookieNames: cookies.map((item) => item.name),
            expiresAt: cookies.map((item) => item.expirationDate || null),
        },
    });
}

let lastHistoryContent = '';
async function exportHistoryToHost() {
    const items = await new Promise((resolve) => chrome.downloads.search({ limit: 2000, orderBy: ['-startTime'] }, resolve));
    // Chrome 下載紀錄被清空（或搜尋暫時回空）時不要覆寫：否則本機 history.json 會被洗成 0 筆（曾發生）
    if (!items || !items.length) return { ok: true, skipped: 'empty-history' };
    const dataItems = items.map((item) => ({ id: item.id, filename: item.filename, url: item.url, finalUrl: item.finalUrl,
      state: item.state, mime: item.mime, fileSize: item.fileSize, startTime: item.startTime, byExtId: item.byExtensionId || '' }));
    const content = JSON.stringify(dataItems);
    if (content === lastHistoryContent) return { ok: true, skipped: 'unchanged-history' };
    const result = await hostRequest({ cmd: 'export', name: 'history', data: { savedAt: Date.now(), items: dataItems } });
    lastHistoryContent = content;
    return result;
}

async function exportAgentState() {
    const result = { ok: false };
    try {
        const session = await exportSessionToHost();
        result.session = session;
        result.ok = true;
    } catch (err) {
        result.sessionError = String((err && err.message) || err);
    }
    try {
        const history = await exportHistoryToHost();
        result.history = history;
        result.ok = true;
    } catch (err) {
        result.historyError = String((err && err.message) || err);
    }
    result.exportedAt = Date.now();
    if (result.ok) {
        try {
            await chrome.storage.local.set({ aceAgentExportAt: result.exportedAt });
        } catch (_) {
            /* ignore */
        }
    }
    return result;
}

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text: String(text || '').slice(0, 6) });
    if (color) chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {
    /* ignore */
  }
}

// Native index codec: accept the original compact shape and bounded gzip envelopes.
async function decodeNativeIndexPayload(value) {
  let index = value;
  if (value?.encoding) {
    if (value.ok !== true || value.encoding !== 'gzip-base64' || typeof value.data !== 'string' || value.data.length > 900 * 1024 || value.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) throw new Error('本機索引壓縮格式不正確或超過傳輸上限');
    let reader;
    try {
      const bytes = Uint8Array.from(atob(value.data), (char) => char.charCodeAt(0));
      reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
      const chunks = [];
      let size = 0;
      while (true) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        size += chunk.byteLength;
        if (size > 32 * 1024 * 1024) throw new Error('本機索引解壓大小超過上限');
        chunks.push(chunk);
      }
      const output = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
      index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output));
    } catch (err) {
      if (err.message === '本機索引解壓大小超過上限') throw err;
      throw new Error('本機索引解壓或 JSON 解析失敗，請更新本機工具後重試');
    } finally { if (reader) await reader.cancel().catch(() => {}); }
  }
  if (!index?.ok || index.apiVersion !== 1 || typeof index.revision !== 'string' || !index.byTask || typeof index.byTask !== 'object' || Array.isArray(index.byTask)) throw new Error('本機索引版本或資料格式不正確，請更新本機工具');
  for (const row of Object.values(index.byTask)) {
    if (!row || typeof row !== 'object' || !row.downloaded || typeof row.downloaded !== 'object' || Array.isArray(row.downloaded) || !Array.isArray(row.completedKeys) || row.completedKeys.some((key) => typeof key !== 'string') || !Array.isArray(row.uncertainKinds) || row.uncertainKinds.some((kind) => typeof kind !== 'string')) throw new Error('本機索引歌曲資料格式不正確，請更新本機工具');
  }
  return index;
}
// End native index codec.

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (['ACE_MUSIC_HUB_GET_CONFIG', 'ACE_MUSIC_HUB_CONFIG', 'ACE_MUSIC_HUB_STATUS', 'ACE_MUSIC_HUB_OPEN', 'ACE_MUSIC_HUB_PROMPT'].includes(msg && msg.type)) {
    return respondLater(async () => await AceMusicHub.create({ chromeApi: chrome, fetchImpl: fetch }).dispatch(msg), sendResponse);
  }
  if (!msg || typeof msg.type !== 'string') return false;
  switch (msg.type) {
    case 'ACE_AUTO_DOWNLOAD_ENABLE':
    case 'ACE_AUTO_DOWNLOAD_CLAIM':
      if (sender?.id !== chrome.runtime.id) return false;
      dispatchAutoDownload ||= AceAutoDownloadClaims.create(chrome.storage.local);
      return respondLater(() => dispatchAutoDownload(msg), sendResponse);
    case 'ACE_HOST_LOCAL_INDEX':
      return respondLater(async () => {
        await exportHistoryForIndex().catch(() => {});
        const result = await hostRequest({ cmd: 'local-index', root: String(msg.root || 'ai音樂') }, 120000);
        if (!result.ok || result.exitCode !== 0 || !result.data?.ok) return { ok: false, error: result.error || result.data?.error || '本機索引未就緒，請更新本機工具' };
        return { ok: true, index: await decodeNativeIndexPayload(result.data) };
      }, sendResponse);
    case 'ACE_OPEN_NAMING':
      return respondLater(async () => {
        const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('naming/index.html') });
        return { ok: true, tabId: tab.id };
      }, sendResponse);
    case 'ACE_NAMING_APPLIED':
      return respondLater(async () => {
        // 命名爐套用改名後：重建本機索引（journal 已記錄搬移鏈），再叫面板重畫。
        let rebuilt = false;
        try {
          const result = await hostRequest({ cmd: 'local-index', root: String(msg.root || 'ai音樂') }, 120000);
          rebuilt = !!(result && result.ok && result.data && result.data.ok);
        } catch { /* 索引重建失敗仍要通知面板，讓它自己重試 */ }
        const tabs = await broadcastToAceTabs({ type: 'ACE_LIBRARY_CHANGED', at: Date.now() });
        return { ok: rebuilt, rebuilt, tabs, renamed: Number(msg.renamed) || 0 };
      }, sendResponse);
    case 'ACE_HOST_STRIP_FINGERPRINTS':
      return respondLater(async () => {
        const result = await hostRequest({ cmd: 'strip-fingerprints' }, 180000);
        if (!result || !result.ok || result.exitCode !== 0) return { ok: false, error: (result && result.error) || '本機工具沒有回應' };
        return { ok: true, data: result.data };
      }, sendResponse);
    // 重新命名這批（背景）：CLI named-copy，只回摘要
    case 'ACE_HOST_NAMED_COPY':
      return respondLater(async () => {
        const result = await hostRequest({ cmd: 'named-copy' }, 600000);
        if (!result || !result.ok || result.exitCode !== 0) return { ok: false, error: (result && result.error) || (result && result.stderr) || '本機工具沒有回應' };
        return { ok: true, data: result.data, stderr: result.stderr };
      }, sendResponse);
    // 讀最近幾輪整理摘要（人看得懂的 Markdown）
    case 'ACE_HOST_ACTIVITY':
      return respondLater(async () => {
        const result = await hostRequest({ cmd: 'activity' }, 60000);
        if (!result || !result.ok || result.exitCode !== 0) return { ok: false, error: (result && result.error) || '本機工具沒有回應' };
        return { ok: true, data: result.data };
      }, sendResponse);
    // 用預設程式打開摘要檔（只允許 .md／.json／.txt，且必須在曲庫或 Downloads 內）
    case 'ACE_HOST_OPEN_FILE':
      return respondLater(async () => {
        const result = await hostRequest({ cmd: 'open-file', path: String(msg.path || '') }, 20000);
        if (!result || !result.ok) return { ok: false, error: (result && result.error) || '本機工具沒有回應' };
        return { ok: true, data: result.data };
      }, sendResponse);
    case 'ACE_OPEN_PLAYER':
      return respondLater(async () => {
        const songId = typeof msg.songId === 'string' && msg.songId.length <= 256 ? msg.songId : '';
        const result = await hostRequest({ cmd: 'player-start', songId }, 30000);
        const data = result.data;
        if (!result.ok || result.exitCode !== 0 || !data?.ok || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(data.url || '')) throw new Error(result.error || data?.error || '播放器尚未就緒，請更新完整套件');
        const windowStore = chrome.storage.session;
        const existingId = windowStore ? (await windowStore.get('acePlayerWindow')).acePlayerWindow : null;
        if (existingId) {
          try { await chrome.windows.update(existingId, { focused: true }); return { ok: true, windowId: existingId }; } catch (_) { /* Closed windows are recreated. */ }
        }
        const url = new URL(data.url);
        if (songId) url.searchParams.set('song', songId);
        const window = await chrome.windows.create({ url: url.href, type: 'popup', width: 1100, height: 780, focused: true });
        if (windowStore) await windowStore.set({ acePlayerWindow: window.id });
        return { ok: true, windowId: window.id };
      }, sendResponse);
    case 'ACE_DOWNLOAD_FILE':
      if (msg.revisedStem && sender?.id !== chrome.runtime.id) return false;
      return respondLater(() => startDownload(msg), sendResponse);
    case 'ACE_CANCEL_DOWNLOAD':
      // 並行下載時要取消所有進行中的下載
      for (const downloadId of Array.from(pending.keys())) {
        try {
          chrome.downloads.cancel(downloadId);
        } catch (_) {
          /* ignore */
        }
      }
      sendResponse({ ok: true });
      return false;
    case 'ACE_BADGE':
      setBadge(msg.text || '', msg.color);
      sendResponse({ ok: true });
      return false;
    case 'ACE_HOST_PING':
      return respondLater(() => hostRequest({ cmd: 'ping' }, 8000), sendResponse);
    case 'ACE_HOST_MOVE':
      return respondLater(() => moveAndRecordDownload(msg), sendResponse);
    case 'ACE_HOST_LIST':
      return respondLater(() => hostRequest({ cmd: 'list', maxDepth: msg.maxDepth || 2, extensions: msg.extensions || [], limit: msg.limit || 5000 }, 30000), sendResponse);
    case 'ACE_HOST_READ':
      return respondLater(() => hostRequest({ cmd: 'read', name: msg.name }, 15000), sendResponse);
    case 'ACE_HOST_ORGANIZE':
      return respondLater(() => hostRequest({ cmd: 'organize', commit: !!msg.commit }, 200000), sendResponse);
    case 'ACE_HOST_TIDY':
      return respondLater(() => hostRequest({ cmd: 'tidy' }, 30000), sendResponse);
    case 'ACE_HOST_BROWSER_INTAKE':
      return respondLater(() => withIntakeStorageReply(() => organizeBrowserIntake(msg, sender)), sendResponse);
    case 'ACE_BROWSER_INTAKE_STATUS':
    case 'ACE_BROWSER_INTAKE_RETRY':
    case 'ACE_BROWSER_INTAKE_AUTO_CONFIG':
      if (sender?.id !== chrome.runtime.id || msg.root != null && !intakeRoot(msg.root)) {
        sendResponse({ ok: false, error: '不接受這個待整理請求' });
        return false;
      }
      return respondLater(() => withIntakeStorageReply(async () => {
        if (msg.type === 'ACE_BROWSER_INTAKE_RETRY') return retryBrowserIntake(msg);
        if (msg.type === 'ACE_BROWSER_INTAKE_AUTO_CONFIG') {
          if (typeof msg.enabled !== 'boolean') return { ok: false, error: '自動補整理設定格式不正確' };
          await syncAutoIntake({ enabled: msg.enabled });
        }
        return intakeAutoStatus(msg.root);
      }), sendResponse);
    case 'ACE_HOST_DEDUPE_CUSTOM':
      return respondLater(() => hostRequest({ cmd: 'dedupe-custom' }, 130000), sendResponse);
    case 'ACE_HOST_EXTRACT_MP3':
      return respondLater(() => hostRequest({ cmd: 'extract-mp3' }, 30000), sendResponse);
    case 'ACE_HOST_WATCH':
      return respondLater(() => hostRequest({ cmd: 'watch' }, 30000), sendResponse);
    case 'ACE_HOST_OPEN_FOLDER':
      return respondLater(() => hostRequest({ cmd: 'open', folder: msg.folder || '' }, 15000), sendResponse);
    case 'ACE_EXPORT_AGENT':
      return respondLater(() => exportAgentState(), sendResponse);
    case 'ACE_HOST_EXPORT_PAGE':
      // 頁面 → agent 的快速通道：只允許頁面快照檔名，不能覆寫 session／history／agent-state
      if (!PAGE_EXPORT_NAMES.has(msg.name)) {
        sendResponse({ ok: false, error: 'invalid export name' });
        return false;
      }
      return respondLater(() => hostRequest({ cmd: 'export', name: msg.name, data: msg.data || {} }, 15000), sendResponse);
    case 'ACE_SAVE_DIAGNOSTICS': {
      // Fixed destination, strict field allowlist, and no account/session data.
      if (!msg.data || !Array.isArray(msg.data.events) || msg.data.events.length > 200 || JSON.stringify(msg.data).length > 262144) {
        sendResponse({ ok: false, error: 'invalid diagnostics snapshot' });
        return false;
      }
      const snapshot = globalThis.AceDLDiagnostics.sanitizeSnapshot(msg.data);
      return respondLater(() => hostRequest({ cmd: 'export', name: 'download-log', data: snapshot }, 15000), sendResponse);
    }
    case 'ACE_AGENT_STATUS':
      return respondLater(async () => {
        const stored = await chrome.storage.local.get(['aceAgentExportAt']);
        let host = { ok: false };
        try {
          host = await hostRequest({ cmd: 'ping' }, 8000);
        } catch (err) {
          host = { ok: false, error: String((err && err.message) || err) };
        }
        return { ok: true, host, exportedAt: stored.aceAgentExportAt || null };
      }, sendResponse);
    case 'ACE_SHOW_FOLDER':
      try {
        if (lastCompletedId != null) chrome.downloads.show(lastCompletedId);
        else chrome.downloads.showDefaultFolder();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
      return false;
    case 'ACE_PING':
      sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
      return false;
    default:
      return false;
  }
});

async function exportAgentQuiet() {
    try {
        const result = await exportAgentState();
        if (result.ok) console.info('[ACE 批量下載] 已同步 Agent 登入狀態');
    } catch (err) {
        /* 本機工具未安裝或未登入：安靜略過 */
    }
}

chrome.runtime.onInstalled.addListener(() => {
    setBadge('');
    try {
        chrome.alarms.create('ace-agent-export', { periodInMinutes: 30, delayInMinutes: 1 });
    } catch (_) {
        /* ignore */
    }
    exportAgentQuiet();
    syncAutoIntake({ wakeBlocked: true, restoreOverdue: true }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
    try {
        chrome.alarms.create('ace-agent-export', { periodInMinutes: 30, delayInMinutes: 1 });
    } catch (_) {
        /* ignore */
    }
    exportAgentQuiet();
    syncAutoIntake({ wakeBlocked: true, restoreOverdue: true }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === 'ace-agent-export') exportAgentQuiet();
    if (alarm && alarm.name === INTAKE_AUTO_ALARM) return runAutoIntake().catch(() => {});
});

syncAutoIntake({ booting: true }).catch(() => {});

// 站點輪換登入 Cookie 時立刻重新匯出給 agent（否則 agent 手上的 Cookie 會過期，要等 30 分鐘的 alarm）。
// 只匯出 session（不重掃下載紀錄）；2 秒 debounce，同一批 Cookie 變動只寫一次。
let cookieExportTimer = 0;
try {
    chrome.cookies.onChanged.addListener((info) => {
        const domain = String((info && info.cookie && info.cookie.domain) || '').replace(/^\./, '');
        if (domain !== 'acemusic.ai' && !domain.endsWith('.acemusic.ai')) return;
        if (info.removed && info.cause === 'overwrite') return; // 覆寫會再觸發一次「新增」，等那次
        clearTimeout(cookieExportTimer);
        cookieExportTimer = setTimeout(() => {
            exportSessionToHost()
                .then(() => chrome.storage.local.set({ aceAgentExportAt: Date.now() }))
                .catch(() => {
                    /* 本機工具未安裝或已登出：安靜略過 */
                });
        }, 2000);
    });
} catch (_) {
    /* 沒有 cookies 權限的環境（測試） */
}
