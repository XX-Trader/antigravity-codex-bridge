'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DEFAULT_HANDOFF } = require('./param-catalog.cjs');
const { saveAtomic } = require('./routing-policy.cjs');
const { withGuardLock } = require('./agy-guard.cjs');

function sanitizeProjectSlug(projectRoot, scope) {
  const base = path.basename(path.resolve(projectRoot || scope?.project || 'default')) || 'project';
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'project';
  const hash = crypto.createHash('sha1').update(String(projectRoot || scope?.project || cleaned).toLowerCase()).digest('hex').slice(0, 6);
  return `${cleaned}-${hash}`;
}

function sameFsPath(a, b) {
  const pa = path.resolve(String(a || ''));
  const pb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function resolveHandoffRootDir(policy, scope, options = {}) {
  const configuredRoot = options.storageDir || policy?.handoff?.storage_dir || null;
  const fallbackBase = scope?.data
    ? path.join(path.resolve(scope.data), 'handoffs')
    : (options.policyPath ? path.join(path.dirname(path.resolve(options.policyPath)), 'handoffs') : null);
  const rootDir = configuredRoot ? path.resolve(configuredRoot) : fallbackBase;
  if (!rootDir) throw new Error('Cannot resolve handoff storage directory; pass --storage-dir or configure handoff.storage_dir');
  return rootDir;
}

function resolveHandoffDir(policy, scope, projectRoot, options = {}) {
  const rootDir = resolveHandoffRootDir(policy, scope, options);
  return path.join(rootDir, sanitizeProjectSlug(projectRoot || scope?.project, scope));
}

function formatLocalDateFolder(nowMs = Date.now(), granularity = 'day') {
  const d = new Date(nowMs);
  const pad = n => String(n).padStart(2, '0');
  const ym = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  return granularity === 'month' ? ym : `${ym}-${pad(d.getDate())}`;
}

function formatLocalStamp(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function resolveHandoffBucketDir(handoffDir, bucket, nowMs = Date.now(), granularity = 'day') {
  const normalized = String(bucket || '').trim().toLowerCase();
  if (normalized === '.tmp' || normalized === 'tmp') {
    return path.join(handoffDir, '.tmp');
  }
  if (normalized === 'active' || normalized === 'archive' || normalized === 'reviews') {
    return path.join(handoffDir, normalized, formatLocalDateFolder(nowMs, granularity));
  }
  return path.join(handoffDir, bucket);
}

function readHandoffIndex(indexFile) {
  if (!indexFile || !fs.existsSync(indexFile)) return [];
  const lines = fs.readFileSync(indexFile, 'utf8').split(/\r?\n/).filter(Boolean);
  const items = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') items.push(obj);
    } catch {}
  }
  return items;
}

function normFsKey(p) {
  const abs = path.resolve(String(p || ''));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function sleepSync(ms) {
  if (!ms || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function writeHandoffIndex(indexFile, items) {
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  const body = items.map(item => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
  const tmp = `${indexFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, indexFile);
        return;
      } catch (err) {
        lastErr = err;
        if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 4) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

const LEGACY_HANDOFF_FILE_RE = /^\d{8}-\d{4}-seq\d+-[a-f0-9]+\.md$/i;
const LEGACY_REVIEW_FILE_RE = /^(?:\d{8}-\d{4}-)?review-diff-[a-f0-9]+\.md$/i;
const HANDOFF_SLUG_DIR_RE = /^.+-[a-f0-9]{6}$/i;
const DAY_MS = 24 * 3600 * 1000;
const REVIEW_INFLIGHT_GRACE_MS = 15 * 60 * 1000;
const round2 = value => Math.round(value * 100) / 100;

function resolveNonCollidingDest(src, dst) {
  if (!fs.existsSync(dst) || sameFsPath(src, dst)) return dst;
  const ext = path.extname(dst);
  const stem = ext ? dst.slice(0, -ext.length) : dst;
  for (let i = 1; i <= 999; i++) {
    const cand = `${stem}-dup${i}${ext}`;
    if (!fs.existsSync(cand)) return cand;
  }
  return `${stem}-dup-${crypto.randomBytes(3).toString('hex')}${ext}`;
}

function unlinkFileSafe(fp) {
  if (!fp) return false;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (!fs.existsSync(fp)) return true;
      fs.unlinkSync(fp);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 3) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return !fs.existsSync(fp);
}

function moveFileSafe(src, dst) {
  if (sameFsPath(src, dst)) return { ok: false, dest: dst };
  const target = resolveNonCollidingDest(src, dst);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(src, target);
      return { ok: true, dest: target };
    } catch (err) {
      if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 3) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      if (err && ['EXDEV', 'EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err.code)) {
        const finalTarget = err.code === 'EEXIST' ? resolveNonCollidingDest(src, target) : target;
        const tmp = `${finalTarget}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
        try {
          fs.copyFileSync(src, tmp);
          fs.renameSync(tmp, finalTarget);
          unlinkFileSafe(src);
          return { ok: true, dest: finalTarget };
        } finally {
          try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
          } catch {}
        }
      }
      throw err;
    }
  }
  return { ok: false, dest: target };
}

function isHandoffProjectDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  let st;
  try { st = fs.statSync(dirPath); } catch { return false; }
  if (!st.isDirectory()) return false;
  if (
    fs.existsSync(path.join(dirPath, 'handoff-index.jsonl')) ||
    fs.existsSync(path.join(dirPath, 'LATEST.md')) ||
    fs.existsSync(path.join(dirPath, '.maintenance-meta.json'))
  ) {
    return true;
  }
  if (!HANDOFF_SLUG_DIR_RE.test(path.basename(dirPath))) return false;
  if (
    fs.existsSync(path.join(dirPath, 'active')) ||
    fs.existsSync(path.join(dirPath, 'archive')) ||
    fs.existsSync(path.join(dirPath, 'reviews'))
  ) {
    return true;
  }
  try {
    for (const e of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (e.isFile() && (LEGACY_HANDOFF_FILE_RE.test(e.name) || LEGACY_REVIEW_FILE_RE.test(e.name))) {
        return true;
      }
    }
  } catch {}
  return false;
}

function collectFilesRecursive(dir, predicate = null) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  const walk = cur => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const fp = path.join(cur, e.name);
      if (e.isDirectory()) {
        walk(fp);
      } else if (e.isFile()) {
        if (predicate && !predicate(e.name, fp)) continue;
        try {
          const st = fs.statSync(fp);
          out.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  };
  walk(dir);
  return out;
}

function removeEmptyDirsBottomUp(dir, removeSelf = false) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let removed = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.isDirectory()) {
      removed += removeEmptyDirsBottomUp(path.join(dir, e.name), true);
    }
  }
  if (removeSelf) {
    try {
      const remaining = fs.readdirSync(dir);
      if (remaining.length === 0) {
        fs.rmdirSync(dir);
        removed += 1;
      }
    } catch {}
  }
  return removed;
}

function countSimulatedEmptyDirs(bucketDir, removedSet, addedDirsSet) {
  if (!bucketDir || !fs.existsSync(bucketDir)) return 0;
  const check = (dir, isSub) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { empty: false, count: 0 }; }
    let subEmptyCount = 0;
    let hasLiveContent = addedDirsSet.has(normFsKey(dir));
    for (const e of entries) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) {
        const sub = check(fp, true);
        subEmptyCount += sub.count;
        if (!sub.empty) hasLiveContent = true;
      } else if (e.isFile()) {
        if (!removedSet.has(normFsKey(fp))) hasLiveContent = true;
      } else {
        // Symlinks or other non-regular entries must never be treated as empty
        hasLiveContent = true;
      }
    }
    const empty = !hasLiveContent;
    return { empty, count: subEmptyCount + (isSub && empty ? 1 : 0) };
  };
  return check(path.resolve(bucketDir), false).count;
}

function maintainHandoffProjectDir(rawProjectHandoffDir, handoffCfg = {}, options = {}) {
  const projectHandoffDir = rawProjectHandoffDir ? path.resolve(rawProjectHandoffDir) : '';
  const nowMs = options.nowMs ?? Date.now();
  const apply = options.apply === true;
  const cfg = { ...DEFAULT_HANDOFF, ...(handoffCfg || {}) };
  const granularity = cfg.date_folder === 'month' ? 'month' : 'day';
  const activeRetentionDays = Math.max(1, Number(cfg.active_retention_days ?? DEFAULT_HANDOFF.active_retention_days));
  const activeRetentionMs = activeRetentionDays * DAY_MS;
  const activeKeepMin = Math.max(1, Math.floor(Number(cfg.active_keep_min ?? DEFAULT_HANDOFF.active_keep_min)));
  const archiveExpireDays = Math.max(0, Math.floor(Number(cfg.archive_expire_days ?? DEFAULT_HANDOFF.archive_expire_days)));
  const archiveExpireMs = archiveExpireDays > 0 ? archiveExpireDays * DAY_MS : null;
  const reviewRetentionDays = Math.max(0, Math.floor(Number(cfg.review_retention_days ?? DEFAULT_HANDOFF.review_retention_days)));
  const reviewRetentionMs = reviewRetentionDays === 0 ? REVIEW_INFLIGHT_GRACE_MS : reviewRetentionDays * DAY_MS;
  const reviewKeepMax = Math.max(0, Math.floor(Number(cfg.review_keep_max ?? DEFAULT_HANDOFF.review_keep_max)));
  const tmpRetentionMs = DAY_MS;
  const protectSet = new Set((options.protectFiles || []).filter(Boolean).map(p => normFsKey(p)));
  const isProtected = fp => protectSet.has(normFsKey(fp));

  const emptySummary = {
    project_dir: projectHandoffDir,
    dry_run: !apply,
    migrated_files: 0,
    archived_files: 0,
    deleted_archived_handoffs: 0,
    deleted_review_packets: 0,
    deleted_tmp_files: 0,
    pruned_index_entries: 0,
    removed_empty_dirs: 0,
    freed_bytes: 0,
    freed_mb: 0,
    freed_by_category: {
      expired_handoffs: { files: 0, bytes: 0 },
      expired_review_packets: { files: 0, bytes: 0 },
      stale_handoff_tmp: { files: 0, bytes: 0 }
    }
  };
  if (!projectHandoffDir || !fs.existsSync(projectHandoffDir)) return emptySummary;

  const indexFile = path.join(projectHandoffDir, 'handoff-index.jsonl');
  const indexItems = readHandoffIndex(indexFile);
  const byExactPath = new Map();
  const byBasename = new Map();
  for (let i = 0; i < indexItems.length; i++) {
    const it = indexItems[i];
    if (!it?.file_path) continue;
    byExactPath.set(normFsKey(it.file_path), i);
    const base = path.basename(it.file_path).toLowerCase();
    if (!byBasename.has(base)) byBasename.set(base, []);
    byBasename.get(base).push(i);
  }

  const findIndexPos = filePath => {
    const norm = normFsKey(filePath);
    if (byExactPath.has(norm)) return byExactPath.get(norm);
    const hits = byBasename.get(path.basename(filePath).toLowerCase());
    if (!hits || hits.length !== 1) return -1;
    const candidateIdx = hits[0];
    const recordedPath = indexItems[candidateIdx]?.file_path;
    // Only fall back by basename if the recorded path no longer exists on disk (avoid hijacking a distinct live file).
    if (recordedPath && fs.existsSync(recordedPath)) return -1;
    return candidateIdx;
  };

  const resolveItemMs = (fileObj, idxPos) => {
    if (idxPos >= 0) {
      const parsed = Date.parse(indexItems[idxPos]?.created_at || '');
      if (Number.isFinite(parsed)) return parsed;
    }
    return fileObj.mtimeMs;
  };

  const activeDir = path.join(projectHandoffDir, 'active');
  const archiveDir = path.join(projectHandoffDir, 'archive');
  const reviewsDir = path.join(projectHandoffDir, 'reviews');
  const tmpDir = path.join(projectHandoffDir, '.tmp');

  // Step A: Scan flat legacy files in projectHandoffDir root
  const flatHandoffs = [];
  const flatReviews = [];
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(projectHandoffDir, { withFileTypes: true }); } catch {}
  for (const e of rootEntries) {
    if (!e.isFile()) continue;
    if (e.name === 'LATEST.md' || e.name === 'handoff-index.jsonl' || e.name === '.maintenance-meta.json' || e.name.endsWith('.lock') || e.name.endsWith('.tmp')) {
      continue;
    }
    const fp = path.join(projectHandoffDir, e.name);
    try {
      const st = fs.statSync(fp);
      if (LEGACY_HANDOFF_FILE_RE.test(e.name)) {
        flatHandoffs.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs, isFlat: true });
      } else if (LEGACY_REVIEW_FILE_RE.test(e.name)) {
        flatReviews.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs, isFlat: true });
      }
    } catch {}
  }

  const isMdFile = name => name.toLowerCase().endsWith('.md');
  const activeFiles = collectFilesRecursive(activeDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const archiveFiles = collectFilesRecursive(archiveDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const reviewFiles = collectFilesRecursive(reviewsDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const tmpFiles = collectFilesRecursive(tmpDir, name => !name.endsWith('.lock'));

  let migratedFiles = 0;
  let archivedFiles = 0;
  let deletedArchivedHandoffs = 0;
  let deletedReviewPackets = 0;
  let deletedTmpFiles = 0;
  let freedBytes = 0;
  let freedHandoffBytes = 0;
  let freedReviewBytes = 0;
  let freedTmpBytes = 0;

  const updatesByKey = new Map();
  const deletesByKey = new Set();
  const deletePositionsPreview = new Set();
  const removedSet = new Set();
  const addedDirsSet = new Set();
  const markRemoved = fp => removedSet.add(normFsKey(fp));
  const markAddedDir = dp => addedDirsSet.add(normFsKey(dp));

  const recordIndexUpdate = (idxPos, filePath, patch) => {
    if (idxPos < 0) return;
    const item = indexItems[idxPos];
    if (item?.handoff_id) updatesByKey.set(`id:${item.handoff_id}`, patch);
    if (item?.file_path) updatesByKey.set(`path:${normFsKey(item.file_path)}`, patch);
    if (filePath) updatesByKey.set(`path:${normFsKey(filePath)}`, patch);
  };
  const recordIndexDelete = (idxPos, filePath) => {
    if (idxPos < 0) return;
    deletePositionsPreview.add(idxPos);
    const item = indexItems[idxPos];
    if (item?.handoff_id) deletesByKey.add(`id:${item.handoff_id}`);
    if (item?.file_path) deletesByKey.add(`path:${normFsKey(item.file_path)}`);
    if (filePath) deletesByKey.add(`path:${normFsKey(filePath)}`);
  };

  // Step B: Active handoffs (plus flat legacy handoffs) -> stay in active/, move to archive/, or expire
  const activeCandidates = [...activeFiles, ...flatHandoffs].map(f => {
    const idxPos = findIndexPos(f.filePath);
    const itemMs = resolveItemMs(f, idxPos);
    return { ...f, idxPos, itemMs, dateFolder: formatLocalDateFolder(itemMs, granularity) };
  });
  activeCandidates.sort((a, b) => b.itemMs - a.itemMs || b.name.localeCompare(a.name));

  for (let i = 0; i < activeCandidates.length; i++) {
    const item = activeCandidates[i];
    if (isProtected(item.filePath)) continue;
    const ageMs = nowMs - item.itemMs;
    const protectedRecent = i < activeKeepMin;
    if (!protectedRecent && ageMs > activeRetentionMs) {
      if (archiveExpireMs !== null && ageMs > archiveExpireMs) {
        if (apply) {
          if (unlinkFileSafe(item.filePath)) {
            deletedArchivedHandoffs += 1;
            freedBytes += item.size;
            freedHandoffBytes += item.size;
            markRemoved(item.filePath);
            recordIndexDelete(item.idxPos, item.filePath);
          }
        } else {
          deletedArchivedHandoffs += 1;
          freedBytes += item.size;
          freedHandoffBytes += item.size;
          markRemoved(item.filePath);
          recordIndexDelete(item.idxPos, item.filePath);
        }
      } else {
        const dst = path.join(archiveDir, item.dateFolder, item.name);
        if (apply) {
          try {
            const moved = moveFileSafe(item.filePath, dst);
            if (moved.ok) {
              archivedFiles += 1;
              if (item.isFlat) migratedFiles += 1;
              markRemoved(item.filePath);
              markAddedDir(path.dirname(moved.dest));
              recordIndexUpdate(item.idxPos, item.filePath, {
                file_path: moved.dest,
                date_folder: item.dateFolder,
                archived: true,
                archived_at: new Date(nowMs).toISOString()
              });
            }
          } catch {}
        } else {
          archivedFiles += 1;
          if (item.isFlat) migratedFiles += 1;
          markRemoved(item.filePath);
          markAddedDir(path.dirname(dst));
        }
      }
    } else if (item.isFlat) {
      const dst = path.join(activeDir, item.dateFolder, item.name);
      if (apply) {
        try {
          const moved = moveFileSafe(item.filePath, dst);
          if (moved.ok) {
            migratedFiles += 1;
            markRemoved(item.filePath);
            markAddedDir(path.dirname(moved.dest));
            recordIndexUpdate(item.idxPos, item.filePath, {
              file_path: moved.dest,
              date_folder: item.dateFolder,
              archived: false
            });
          }
        } catch {}
      } else {
        migratedFiles += 1;
        markRemoved(item.filePath);
        markAddedDir(path.dirname(dst));
      }
    } else if (item.idxPos >= 0) {
      // Self-heal active files whose index still points to an outdated path or archived=true
      const cur = indexItems[item.idxPos];
      if (cur.archived || !sameFsPath(cur.file_path, item.filePath)) {
        recordIndexUpdate(item.idxPos, item.filePath, {
          file_path: item.filePath,
          date_folder: cur.date_folder || item.dateFolder,
          archived: false
        });
      }
    }
  }

  // Step C: Archive handoffs -> delete after archive_expire_days (default 60d)
  for (const f of archiveFiles) {
    if (isProtected(f.filePath)) continue;
    const idxPos = findIndexPos(f.filePath);
    const itemMs = resolveItemMs(f, idxPos);
    const ageMs = nowMs - itemMs;
    if (archiveExpireMs !== null && ageMs > archiveExpireMs) {
      if (apply) {
        if (unlinkFileSafe(f.filePath)) {
          deletedArchivedHandoffs += 1;
          freedBytes += f.size;
          freedHandoffBytes += f.size;
          markRemoved(f.filePath);
          recordIndexDelete(idxPos, f.filePath);
        }
      } else {
        deletedArchivedHandoffs += 1;
        freedBytes += f.size;
        freedHandoffBytes += f.size;
        markRemoved(f.filePath);
        recordIndexDelete(idxPos, f.filePath);
      }
    } else if (idxPos >= 0) {
      const cur = indexItems[idxPos];
      if (!cur.archived || !sameFsPath(cur.file_path, f.filePath)) {
        recordIndexUpdate(idxPos, f.filePath, {
          file_path: f.filePath,
          date_folder: cur.date_folder || formatLocalDateFolder(itemMs, granularity),
          archived: true,
          archived_at: cur.archived_at || new Date(nowMs).toISOString()
        });
      }
    }
  }

  // Step D: Review packets -> keep newest <= review_keep_max AND <= effectiveReviewWindowMs (0d = 15m async grace)
  const reviewCandidates = [...reviewFiles, ...flatReviews];
  reviewCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (let i = 0; i < reviewCandidates.length; i++) {
    const item = reviewCandidates[i];
    if (isProtected(item.filePath)) continue;
    const ageMs = nowMs - item.mtimeMs;
    const keep = reviewKeepMax > 0 && i < reviewKeepMax && ageMs <= reviewRetentionMs;
    if (!keep) {
      if (apply) {
        if (unlinkFileSafe(item.filePath)) {
          deletedReviewPackets += 1;
          freedBytes += item.size;
          freedReviewBytes += item.size;
          markRemoved(item.filePath);
        }
      } else {
        deletedReviewPackets += 1;
        freedBytes += item.size;
        freedReviewBytes += item.size;
        markRemoved(item.filePath);
      }
    } else if (item.isFlat) {
      const dateFolder = formatLocalDateFolder(item.mtimeMs, granularity);
      const dst = path.join(reviewsDir, dateFolder, item.name);
      if (apply) {
        try {
          const moved = moveFileSafe(item.filePath, dst);
          if (moved.ok) {
            migratedFiles += 1;
            markRemoved(item.filePath);
            markAddedDir(path.dirname(moved.dest));
          }
        } catch {}
      } else {
        migratedFiles += 1;
        markRemoved(item.filePath);
        markAddedDir(path.dirname(dst));
      }
    }
  }

  // Step E: Stale .tmp files (> 24h)
  for (const f of tmpFiles) {
    if (isProtected(f.filePath)) continue;
    if ((nowMs - f.mtimeMs) > tmpRetentionMs) {
      if (apply) {
        if (unlinkFileSafe(f.filePath)) {
          deletedTmpFiles += 1;
          freedBytes += f.size;
          freedTmpBytes += f.size;
          markRemoved(f.filePath);
        }
      } else {
        deletedTmpFiles += 1;
        freedBytes += f.size;
        freedTmpBytes += f.size;
        markRemoved(f.filePath);
      }
    }
  }

  // Short-locked read-merge-write of handoff-index.jsonl (prevents overwriting concurrent executeHandoff appends)
  let prunedIndexEntries = 0;
  if (apply) {
    prunedIndexEntries = withGuardLock(indexFile, () => {
      const latestItems = readHandoffIndex(indexFile);
      const nextIndex = [];
      let pruned = 0;
      let changed = false;
      for (const cur of latestItems) {
        const idKey = cur?.handoff_id ? `id:${cur.handoff_id}` : null;
        const pathKey = cur?.file_path ? `path:${normFsKey(cur.file_path)}` : null;
        const shouldDelete = (idKey && deletesByKey.has(idKey)) || (pathKey && deletesByKey.has(pathKey));
        if (shouldDelete) {
          pruned += 1;
          changed = true;
          continue;
        }
        const upd = (idKey && updatesByKey.get(idKey)) || (pathKey && updatesByKey.get(pathKey)) || null;
        if (upd) {
          nextIndex.push({ ...cur, ...upd });
          changed = true;
          continue;
        }
        if (archiveExpireMs !== null && cur?.file_path && !fs.existsSync(cur.file_path)) {
          const createdMs = Date.parse(cur.created_at || '');
          if (Number.isFinite(createdMs) && (nowMs - createdMs) > archiveExpireMs) {
            pruned += 1;
            changed = true;
            continue;
          }
        }
        nextIndex.push(cur);
      }
      if (changed) {
        writeHandoffIndex(indexFile, nextIndex);
      }
      return pruned;
    });
  } else {
    if (archiveExpireMs !== null) {
      for (let i = 0; i < indexItems.length; i++) {
        if (deletePositionsPreview.has(i)) continue;
        const cur = indexItems[i];
        const idKey = cur?.handoff_id ? `id:${cur.handoff_id}` : null;
        const pathKey = cur?.file_path ? `path:${normFsKey(cur.file_path)}` : null;
        if ((idKey && updatesByKey.has(idKey)) || (pathKey && updatesByKey.has(pathKey))) continue;
        if (!cur?.file_path || fs.existsSync(cur.file_path)) continue;
        const createdMs = Date.parse(cur.created_at || '');
        if (Number.isFinite(createdMs) && (nowMs - createdMs) > archiveExpireMs) {
          deletePositionsPreview.add(i);
        }
      }
    }
    prunedIndexEntries = deletePositionsPreview.size;
  }

  // Step F: Clean empty date subdirectories under active/, archive/, reviews/, .tmp/
  let removedEmptyDirs = 0;
  if (apply) {
    for (const bucketDir of [activeDir, archiveDir, reviewsDir, tmpDir]) {
      removedEmptyDirs += removeEmptyDirsBottomUp(bucketDir, false);
    }
  } else {
    for (const bucketDir of [activeDir, archiveDir, reviewsDir, tmpDir]) {
      removedEmptyDirs += countSimulatedEmptyDirs(bucketDir, removedSet, addedDirsSet);
    }
  }

  return {
    project_dir: projectHandoffDir,
    dry_run: !apply,
    migrated_files: migratedFiles,
    archived_files: archivedFiles,
    deleted_archived_handoffs: deletedArchivedHandoffs,
    deleted_review_packets: deletedReviewPackets,
    deleted_tmp_files: deletedTmpFiles,
    pruned_index_entries: prunedIndexEntries,
    removed_empty_dirs: removedEmptyDirs,
    freed_bytes: freedBytes,
    freed_mb: round2(freedBytes / 1048576),
    freed_by_category: {
      expired_handoffs: { files: deletedArchivedHandoffs, bytes: freedHandoffBytes },
      expired_review_packets: { files: deletedReviewPackets, bytes: freedReviewBytes },
      stale_handoff_tmp: { files: deletedTmpFiles, bytes: freedTmpBytes }
    }
  };
}

function cleanupReviewPacketsForProject(rawProjectHandoffDir, handoffCfg = {}, options = {}) {
  const projectHandoffDir = rawProjectHandoffDir ? path.resolve(rawProjectHandoffDir) : '';
  if (!projectHandoffDir || !fs.existsSync(projectHandoffDir)) {
    return { deleted: 0, migrated: 0, freed_bytes: 0, removed_empty_dirs: 0 };
  }
  const nowMs = options.nowMs ?? Date.now();
  const apply = options.apply !== false;
  const cfg = { ...DEFAULT_HANDOFF, ...(handoffCfg || {}) };
  const granularity = cfg.date_folder === 'month' ? 'month' : 'day';
  const reviewRetentionDays = Math.max(0, Math.floor(Number(cfg.review_retention_days ?? DEFAULT_HANDOFF.review_retention_days)));
  const effectiveWindowMs = reviewRetentionDays === 0 ? REVIEW_INFLIGHT_GRACE_MS : reviewRetentionDays * DAY_MS;
  const reviewKeepMax = Math.max(0, Math.floor(Number(cfg.review_keep_max ?? DEFAULT_HANDOFF.review_keep_max)));
  const protectSet = new Set((options.protectFiles || []).filter(Boolean).map(p => normFsKey(p)));
  const isProtected = fp => protectSet.has(normFsKey(fp));

  const reviewsDir = path.join(projectHandoffDir, 'reviews');
  const isMdFile = name => name.toLowerCase().endsWith('.md');
  const reviewFiles = collectFilesRecursive(reviewsDir, isMdFile).map(f => ({ ...f, isFlat: false }));
  const flatReviews = [];
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(projectHandoffDir, { withFileTypes: true }); } catch {}
  for (const e of rootEntries) {
    if (!e.isFile() || !LEGACY_REVIEW_FILE_RE.test(e.name)) continue;
    const fp = path.join(projectHandoffDir, e.name);
    try {
      const st = fs.statSync(fp);
      flatReviews.push({ filePath: fp, name: e.name, size: st.size, mtimeMs: st.mtimeMs, isFlat: true });
    } catch {}
  }

  const candidates = [...reviewFiles, ...flatReviews];
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  let deleted = 0;
  let migrated = 0;
  let freedBytes = 0;
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if (isProtected(item.filePath)) continue;
    const ageMs = nowMs - item.mtimeMs;
    const keep = reviewKeepMax > 0 && i < reviewKeepMax && ageMs <= effectiveWindowMs;
    if (!keep) {
      if (apply) {
        if (unlinkFileSafe(item.filePath)) {
          deleted += 1;
          freedBytes += item.size;
        }
      } else {
        deleted += 1;
        freedBytes += item.size;
      }
    } else if (item.isFlat) {
      const dst = path.join(reviewsDir, formatLocalDateFolder(item.mtimeMs, granularity), item.name);
      if (apply) {
        try {
          const moved = moveFileSafe(item.filePath, dst);
          if (moved.ok) migrated += 1;
        } catch {}
      } else {
        migrated += 1;
      }
    }
  }

  const removedEmptyDirs = apply ? removeEmptyDirsBottomUp(reviewsDir, false) : 0;
  return { deleted, migrated, freed_bytes: freedBytes, removed_empty_dirs: removedEmptyDirs };
}

function cleanupConsumedEphemeralPromptFile(promptFile, handoffRootDirs = []) {
  if (!promptFile || typeof promptFile !== 'string') return { cleaned: false };
  const resolved = path.resolve(promptFile);
  if (!fs.existsSync(resolved)) return { cleaned: false };
  let st;
  try { st = fs.statSync(resolved); } catch { return { cleaned: false }; }
  if (!st.isFile()) return { cleaned: false };
  const baseLower = path.basename(resolved).toLowerCase();
  if (baseLower === 'latest.md' || baseLower.endsWith('.lock')) return { cleaned: false };

  for (const rawRoot of handoffRootDirs || []) {
    if (!rawRoot || typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const rootAbs = path.resolve(rawRoot.trim());
    const rel = path.relative(rootAbs, resolved);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep).filter(Boolean);
    let bucketRoot = null;
    if (parts.length >= 2 && (parts[0] === 'reviews' || parts[0] === '.tmp')) {
      bucketRoot = path.join(rootAbs, parts[0]);
    } else if (parts.length >= 3 && (parts[1] === 'reviews' || parts[1] === '.tmp')) {
      bucketRoot = path.join(rootAbs, parts[0], parts[1]);
    }
    if (!bucketRoot) continue;
    const ok = unlinkFileSafe(resolved);
    if (ok) {
      removeEmptyDirsBottomUp(bucketRoot, false);
      return { cleaned: true, file: resolved };
    }
  }
  return { cleaned: false };
}

function maybeAutoMaintainProjectHandoffs(projectHandoffDir, handoffCfg = {}, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const cfg = { ...DEFAULT_HANDOFF, ...(handoffCfg || {}) };
  const intervalHours = Number(cfg.auto_maintain_interval_hours ?? DEFAULT_HANDOFF.auto_maintain_interval_hours);
  if (!Number.isFinite(intervalHours) || intervalHours <= 0) {
    return { skipped: true, reason: 'disabled' };
  }
  if (!projectHandoffDir || !fs.existsSync(projectHandoffDir)) {
    return { skipped: true, reason: 'dir_missing' };
  }
  const metaFile = path.join(projectHandoffDir, '.maintenance-meta.json');
  try {
    if (fs.existsSync(metaFile)) {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const lastMs = Date.parse(meta?.last_run_at || '');
      if (Number.isFinite(lastMs) && (nowMs - lastMs) < intervalHours * 3600 * 1000) {
        return { skipped: true, reason: 'throttled', last_run_at: meta.last_run_at };
      }
    }
  } catch {}

  const summary = maintainHandoffProjectDir(projectHandoffDir, cfg, {
    nowMs,
    apply: true,
    protectFiles: options.protectFiles || []
  });
  try {
    saveAtomic(metaFile, {
      schema: 1,
      last_run_at: new Date(nowMs).toISOString(),
      last_summary: summary
    });
  } catch {}
  return { skipped: false, ...summary };
}

function maintainHandoffStorage({ rootDirs = [], projectDirs = [], policy = {}, nowMs = Date.now(), apply = false, protectFiles = [] } = {}) {
  const handoffCfg = { ...DEFAULT_HANDOFF, ...(policy?.handoff || {}) };
  const resolvedRoots = [];
  const seenRoots = new Set();
  for (const r of rootDirs || []) {
    if (!r || typeof r !== 'string') continue;
    const abs = path.resolve(r);
    const key = normFsKey(abs);
    if (seenRoots.has(key) || !fs.existsSync(abs)) continue;
    seenRoots.add(key);
    resolvedRoots.push(abs);
  }

  const targetProjectDirs = [];
  const seenProjects = new Set();
  const addProjectDir = p => {
    if (!p || typeof p !== 'string') return;
    const abs = path.resolve(p);
    const key = normFsKey(abs);
    if (seenProjects.has(key) || !fs.existsSync(abs)) return;
    seenProjects.add(key);
    targetProjectDirs.push(abs);
  };

  for (const root of resolvedRoots) {
    // If the caller pointed directly to a single project handoff directory, maintain it directly without scanning bucket subdirs.
    if (
      fs.existsSync(path.join(root, 'handoff-index.jsonl')) ||
      fs.existsSync(path.join(root, 'LATEST.md')) ||
      fs.existsSync(path.join(root, '.maintenance-meta.json'))
    ) {
      addProjectDir(root);
      continue;
    }
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) {
        const cand = path.join(root, e.name);
        if (isHandoffProjectDir(cand)) {
          addProjectDir(cand);
        }
      }
    }
  }
  for (const p of projectDirs || []) {
    if (isHandoffProjectDir(p)) addProjectDir(p);
  }

  const projects = [];
  let migratedFiles = 0;
  let archivedFiles = 0;
  let deletedArchivedHandoffs = 0;
  let deletedReviewPackets = 0;
  let deletedTmpFiles = 0;
  let prunedIndexEntries = 0;
  let removedEmptyDirs = 0;
  let freedBytes = 0;
  let freedHandoffBytes = 0;
  let freedReviewBytes = 0;
  let freedTmpBytes = 0;

  for (const pDir of targetProjectDirs) {
    const res = maintainHandoffProjectDir(pDir, handoffCfg, { nowMs, apply, protectFiles });
    projects.push(res);
    migratedFiles += res.migrated_files;
    archivedFiles += res.archived_files;
    deletedArchivedHandoffs += res.deleted_archived_handoffs;
    deletedReviewPackets += res.deleted_review_packets;
    deletedTmpFiles += res.deleted_tmp_files;
    prunedIndexEntries += res.pruned_index_entries;
    removedEmptyDirs += res.removed_empty_dirs;
    freedBytes += res.freed_bytes;
    freedHandoffBytes += res.freed_by_category?.expired_handoffs?.bytes || 0;
    freedReviewBytes += res.freed_by_category?.expired_review_packets?.bytes || 0;
    freedTmpBytes += res.freed_by_category?.stale_handoff_tmp?.bytes || 0;
  }

  return {
    dry_run: !apply,
    roots: resolvedRoots,
    scanned_projects: projects.length,
    migrated_files: migratedFiles,
    archived_files: archivedFiles,
    deleted_archived_handoffs: deletedArchivedHandoffs,
    deleted_review_packets: deletedReviewPackets,
    deleted_tmp_files: deletedTmpFiles,
    pruned_index_entries: prunedIndexEntries,
    removed_empty_dirs: removedEmptyDirs,
    freed_bytes: freedBytes,
    freed_mb: round2(freedBytes / 1048576),
    freed_by_category: {
      expired_handoffs: { files: deletedArchivedHandoffs, bytes: freedHandoffBytes },
      expired_review_packets: { files: deletedReviewPackets, bytes: freedReviewBytes },
      stale_handoff_tmp: { files: deletedTmpFiles, bytes: freedTmpBytes }
    },
    projects
  };
}

module.exports = {
  REVIEW_INFLIGHT_GRACE_MS,
  sanitizeProjectSlug,
  sameFsPath,
  normFsKey,
  sleepSync,
  resolveHandoffRootDir,
  resolveHandoffDir,
  formatLocalDateFolder,
  formatLocalStamp,
  resolveHandoffBucketDir,
  readHandoffIndex,
  writeHandoffIndex,
  resolveNonCollidingDest,
  unlinkFileSafe,
  moveFileSafe,
  isHandoffProjectDir,
  collectFilesRecursive,
  removeEmptyDirsBottomUp,
  countSimulatedEmptyDirs,
  maintainHandoffProjectDir,
  cleanupReviewPacketsForProject,
  cleanupConsumedEphemeralPromptFile,
  maybeAutoMaintainProjectHandoffs,
  maintainHandoffStorage
};
