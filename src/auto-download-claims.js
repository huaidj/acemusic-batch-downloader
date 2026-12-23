// The service worker is the only writer for automatic dispatch receipts.
'use strict';

const AceAutoDownloadClaims = (() => {
  const NEW_KEY = 'aceAutoNew';
  const ASSET_KEY = 'aceAutoDownloadAssetsV1';
  const SETTINGS_KEY = 'aceSettings';
  const LEGACY_LIMIT = 500;
  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
  const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\x00-\x1f]/.test(value);
  const validFingerprint = (value) => typeof value === 'string' && value.length > 0 && value.length <= 131072;

  function readNewState(raw) {
    if (raw === undefined) raw = {};
    if (!isRecord(raw) || (raw.version !== undefined && raw.version !== 2) ||
        (raw.since !== undefined && !isTime(raw.since)) || (raw.done !== undefined && !isRecord(raw.done)) ||
        (raw.legacyBlockThrough !== undefined && !isTime(raw.legacyBlockThrough))) {
      throw new Error('新歌自動下載紀錄格式不正確');
    }
    const done = Object.assign(Object.create(null), raw.done);
    if (!raw.since && Object.keys(done).length) throw new Error('新歌自動下載啟用時間無法確認');
    let legacyBlockThrough = raw.legacyBlockThrough || 0;
    if (raw.version === undefined && Object.keys(done).length >= LEGACY_LIMIT) {
      for (const receipt of Object.values(done)) {
        if (!isTime(receipt?.at)) throw new Error('舊版下載紀錄的排程時間無法確認');
        legacyBlockThrough = Math.max(legacyBlockThrough, receipt.at);
      }
    }
    return { version: 2, since: raw.since || 0, done, legacyBlockThrough };
  }

  function claimSongs(state, items, now) {
    if (!state.since) throw new Error('新歌自動下載尚未啟用');
    const claimed = new Set();
    let changed = false;
    for (const item of items) {
      const { taskId, fingerprint, createdAt } = item;
      const previous = state.done[taskId];
      if (previous !== undefined && (!isRecord(previous) || !isTime(previous.at) || !validFingerprint(previous.stems) ||
          (previous.previous !== undefined && (!Array.isArray(previous.previous) || !previous.previous.every(validFingerprint))))) {
        throw new Error('舊版歌曲下載紀錄無法確認');
      }
      if (createdAt < state.since || (!previous && createdAt <= state.legacyBlockThrough) ||
          previous?.stems === fingerprint || previous?.previous?.includes(fingerprint) || claimed.has(taskId)) continue;
      // Old releases recorded only the stem group and count. For a song already
      // complete at its prior dispatch, use the current detailed snapshot as its baseline.
      const legacyBaseline = previous && /^(?:none|\d+:\d+)$/.test(previous.stems) && createdAt <= previous.at;
      state.done[taskId] = {
        at: legacyBaseline ? previous.at : now,
        stems: fingerprint,
        ...(previous ? { previous: [...(previous.previous || []), previous.stems] } : {}),
      };
      changed = true;
      if (!legacyBaseline) claimed.add(taskId);
    }
    return { claimed, changed };
  }

  function claimAssets(state, assets, claimedSongs) {
    const indexes = [];
    const revised = [];
    const stemTasks = new Set();
    function reserve(asset, index) {
      const stem = asset.kind === 'stems';
      const identity = JSON.stringify([asset.taskId, asset.kind, stem ? asset.trackId : '']);
      const fingerprint = stem ? asset.fingerprint : asset.kind;
      // A present receipt must contain at least one revision. Never replay ambiguous state.
      const known = Object.hasOwn(state, identity);
      const previous = known ? state[identity] : [];
      if (known && (!Array.isArray(previous) || !previous.length || !previous.every(validFingerprint))) {
        throw new Error('自動下載檔案紀錄格式不正確');
      }
      if (previous.includes(fingerprint)) return false;
      state[identity] = [...previous, fingerprint];
      indexes.push(index);
      if (stem && (previous.length || asset.revisesExisting === true)) revised.push(index);
      return true;
    }
    assets.forEach((asset, index) => {
      if (asset.kind === 'stems' && (!claimedSongs || claimedSongs.has(asset.taskId)) && reserve(asset, index)) stemTasks.add(asset.taskId);
    });
    assets.forEach((asset, index) => {
      if (asset.kind !== 'stems' && (claimedSongs || stemTasks).has(asset.taskId)) reserve(asset, index);
    });
    return { assetIndexes: indexes, revisedAssetIndexes: revised };
  }

  function validSong(item) {
    return validId(item?.taskId) && isTime(item.createdAt) && validFingerprint(item.fingerprint);
  }

  function validAsset(item) {
    return validId(item?.taskId) && (item.kind === 'stems'
      ? validId(item.trackId) && validFingerprint(item.fingerprint)
      : item.kind === 'midi' || item.kind === 'musicxml');
  }

  function create(storage, now = Date.now) {
    let mutation = Promise.resolve();
    return (msg) => {
      const work = mutation.then(async () => {
        if (msg.type === 'ACE_AUTO_DOWNLOAD_ENABLE') {
          const saved = await storage.get([NEW_KEY]);
          const prior = saved[NEW_KEY];
          const state = readNewState(prior);
          const initialized = !state.since;
          if (initialized) state.since = now();
          if (initialized || prior?.version !== state.version) await storage.set({ [NEW_KEY]: state });
          return { ok: true, state, initialized };
        }

        const newSongs = msg.mode === 'new';
        const items = msg.items ?? [];
        const assets = msg.assets ?? [];
        if ((!newSongs && msg.mode !== 'stems') || !Array.isArray(items) ||
            (newSongs ? !items.every(validSong) : items.length !== 0) ||
            !Array.isArray(assets) || !assets.every(validAsset)) {
          return { ok: false, error: '自動下載排程資料格式不正確' };
        }

        const saved = await storage.get([NEW_KEY, ASSET_KEY, SETTINGS_KEY]);
        const options = saved[SETTINGS_KEY]?.options;
        if (newSongs ? options?.autoNew !== true : options?.autoStems === false) {
          return { ok: true, claimed: [], assetIndexes: [] };
        }
        const state = newSongs ? readNewState(saved[NEW_KEY]) : null;
        const songClaims = state ? claimSongs(state, items, now()) : null;
        const claimedSongs = songClaims?.claimed ?? null;
        const oldAssets = saved[ASSET_KEY];
        if (oldAssets !== undefined && !isRecord(oldAssets)) throw new Error('自動下載檔案紀錄格式不正確');
        const assetState = Object.assign(Object.create(null), oldAssets);
        const claims = claimAssets(assetState, assets, claimedSongs);
        const writes = {};
        if (songClaims?.changed || (state && saved[NEW_KEY]?.version !== state.version)) writes[NEW_KEY] = state;
        if (claims.assetIndexes.length) writes[ASSET_KEY] = assetState;
        if (Object.keys(writes).length) await storage.set(writes);
        return { ok: true, claimed: [...(claimedSongs || [])], ...claims };
      });
      mutation = work.catch(() => {});
      return work.catch(() => ({ ok: false, error: '自動下載紀錄無法確認或保存' }));
    };
  }

  return { create };
})();
