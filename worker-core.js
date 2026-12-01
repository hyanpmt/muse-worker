// ============================================================================
// MUSE WEB WORKER (TÁCH RIÊNG KHUNG GIỜ REELS & BÀI VIẾT + CHỐNG SPAM)
// ============================================================================
const WORKER_PIN = 'MUSE_CEO_2026';
const GRAPH_API_VER = 'v26.0';
const QUEUE_ROOT_NAME = 'Muse-Facebook-Queue';
const MARKER_FILE_NAME = '.facebook-publisher.json';
const MAX_RUN_MS = 240000;
let ACTIVE_SCRIPT_PROPS = null;

function setActiveProps(props) {
  ACTIVE_SCRIPT_PROPS = props || PropertiesService.getScriptProperties();
}

function getProps() {
  return ACTIVE_SCRIPT_PROPS || PropertiesService.getScriptProperties();
}

function getOrCreateStorageId() {
  const p = getProps();
  let sid = p.getProperty('W_STORAGE_ID');
  if (!sid) {
    sid = 'st_' + Utilities.getUuid().slice(0, 12);
    p.setProperty('W_STORAGE_ID', sid);
  }
  return sid;
}

function doGet(e, props) {
  setActiveProps(props);
  return ContentService.createTextOutput(JSON.stringify({
    ok: true,
    service: 'Muse Web Worker',
    timeVn: formatVnTime(new Date())
  })).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e, props) {
  setActiveProps(props);
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.secret !== WORKER_PIN) {
      return jsonOut({ ok: false, error: 'Sai mã PIN bảo mật.' });
    }

    const action = String(body.action || '');
    if (action === 'GET_FULL_STATE') return jsonOut(handleGetFullState());
    if (action === 'TOGGLE_247') return jsonOut(handleToggle247(!!body.enable));
    if (action === 'ADD_PAGES') return jsonOut(handleAddPages(body));
    if (action === 'SCAN_META_ONLY') return jsonOut(handleScanMetaOnly(body));
    if (action === 'BULK_PAGE_ACTION') return jsonOut(handleBulkPageAction(body));
    if (action === 'EXPORT_PAGES') return jsonOut(handleExportPages(body.pageIds || []));
    if (action === 'IMPORT_PAGES_RAW') return jsonOut(handleImportPagesRaw(body.pages || []));
    if (action === 'SAVE_PAGE_CONFIG') return jsonOut(handleSavePageConfig(body.config || {}));
    if (action === 'SAVE_SYS_SETTINGS') return jsonOut(handleSaveSysSettings(body.sys || {}));
    if (action === 'CLEAR_COOLDOWN') return jsonOut(handleClearCooldown(body.pageId || ''));
    if (action === 'RUN_DOCTOR') return jsonOut({ ok: true, doctor: runWorkerDoctor() });
    if (action === 'GET_PAGE_QUEUE') return jsonOut(handleGetPageQueue(body.pageId));
    if (action === 'PUBLISH_SINGLE_JOB') return jsonOut(handlePublishSingleJob(body.pageId, body.folderName, !!body.publishNow));
    if (action === 'RUN_PUBLISHER_NOW') {
      const scanRes = enqueueDriveJobsForPages(body.pageId || '', true);
      const dispRes = processDelayedDispatchQueue(Date.now());
      return jsonOut({
        ok: true,
        result: {
          processed: dispRes.processed,
          details: [].concat(scanRes.details || [], dispRes.details || []),
          msg: 'Đã nạp ' + scanRes.enqueued + ' bài vào hàng giãn cách, gửi ngay ' + dispRes.processed + ' bài tới hạn.'
        }
      });
    }

    return jsonOut({ ok: false, error: 'Lệnh không hỗ trợ: ' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err.message || err) });
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ============================================================================
// 1. LƯU TRỮ CẤU HÌNH, HÀNG ĐỢI GIÃN CÁCH 10 PHÚT & QUOTA
// ============================================================================
function extractDriveFolderId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : s;
}

function getWorkerData() {
  const p = getProps();
  let pages = [];
  let sys = {};
  try { pages = JSON.parse(p.getProperty('W_PAGES') || '[]'); } catch (_) {}
  try { sys = JSON.parse(p.getProperty('W_SYS') || '{}'); } catch (_) {}

  sys = Object.assign({
    centerWebAppUrl: '',
    queueRootFolderId: '',
    defaultFixedSlots: '06:00, 09:00, 11:30, 15:00, 17:30, 20:00',
    defaultReelSlots: '07:30, 12:00, 19:30, 21:00',
    scanTimes: '05:30, 10:30, 14:30, 18:30, 21:30',
    maxJobsPerScan: 5,
    samePageGapMinutes: 10,
    maintenanceMode: false,
    saveHistoryToDrive: true
  }, sys);

  return { pages: pages, sys: sys };
}

function saveWorkerPages(pages) {
  getProps().setProperty('W_PAGES', JSON.stringify(pages || []));
}

function saveWorkerSys(sys) {
  getProps().setProperty('W_SYS', JSON.stringify(sys || {}));
}

function getDispatchQueue() {
  const p = getProps();
  try { return JSON.parse(p.getProperty('W_DISPATCH_Q') || '[]'); } catch (_) { return []; }
}

function saveDispatchQueue(arr) {
  getProps().setProperty('W_DISPATCH_Q', JSON.stringify(arr || []));
}

function getQuotaTracker() {
  const p = getProps();
  const today = formatVnDate(new Date());
  let q = {
    date: today,
    usedMs: 0,
    scanMs: 0, scanCount: 0,
    metaMs: 0, metaCount: 0,
    idleMs: 0, idleCount: 0,
    recentRuns: []
  };
  try {
    const saved = JSON.parse(p.getProperty('W_QUOTA') || '{}');
    if (saved.date === today) {
      q = Object.assign(q, saved);
      if (!Array.isArray(q.recentRuns)) q.recentRuns = [];
    }
  } catch (_) {}
  return q;
}

function recordQuotaDetail(totalMs, scanMs, scanCount, metaMs, metaCount, note) {
  const q = getQuotaTracker();
  const tMs = Math.max(0, Number(totalMs) || 0);
  const sMs = Math.max(0, Number(scanMs) || 0);
  const mMs = Math.max(0, Number(metaMs) || 0);
  const iMs = Math.max(0, tMs - sMs - mMs);

  q.usedMs += tMs;
  q.scanMs += sMs;
  q.scanCount += Number(scanCount || 0);
  q.metaMs += mMs;
  q.metaCount += Number(metaCount || 0);

  if (Number(scanCount || 0) === 0 && Number(metaCount || 0) === 0) {
    q.idleMs += tMs;
    q.idleCount += 1;
  } else {
    q.idleMs += iMs;
  }

  q.recentRuns.unshift({
    time: formatVnTime(new Date()).slice(11, 19),
    totalSec: Math.round(tMs / 100) / 10,
    scanSec: Math.round(sMs / 100) / 10,
    metaSec: Math.round(mMs / 100) / 10,
    note: String(note || (Number(scanCount || 0) || Number(metaCount || 0) ? ('Quét: ' + (scanCount || 0) + ' · Meta: ' + (metaCount || 0)) : 'Nhịp nghỉ 5p'))
  });
  if (q.recentRuns.length > 15) q.recentRuns = q.recentRuns.slice(0, 15);

  getProps().setProperty('W_QUOTA', JSON.stringify(q));
}

function addQuotaUsedMs(ms) {
  recordQuotaDetail(ms, 0, 0, 0, 0, 'Tác vụ hệ thống');
}

// ============================================================================
// 2. CẦU DAO CHỐNG SPAM / RATE LIMIT CỦA META
// ============================================================================
function detectMetaSpamError(reasonText) {
  const msg = String(reasonText || '').toLowerCase();
  const isBlock368 = msg.includes('368') ||
                     msg.includes('temporarily blocked') ||
                     msg.includes('limit how often') ||
                     msg.includes('action blocked') ||
                     msg.includes('spam');
  const isRateLimit = msg.includes('(#4)') ||
                      msg.includes('(#17)') ||
                      msg.includes('(#32)') ||
                      msg.includes('(#613)') ||
                      msg.includes('too many calls') ||
                      msg.includes('rate limit') ||
                      msg.includes('try again later');

  if (isBlock368) {
    return { isSpam: true, level: 'SEVERE_368', cooldownHours: 12, pauseSameAccountHours: 3 };
  }
  if (isRateLimit) {
    return { isSpam: true, level: 'RATE_LIMIT', cooldownHours: 2, pauseSameAccountHours: 0 };
  }
  return { isSpam: false };
}

function applySpamCooldown(page, reasonText, spamInfo) {
  const { pages } = getWorkerData();
  const nowMs = Date.now();
  const pageUntilMs = nowMs + spamInfo.cooldownHours * 3600 * 1000;
  const accUntilMs = spamInfo.pauseSameAccountHours > 0
    ? (nowMs + spamInfo.pauseSameAccountHours * 3600 * 1000)
    : 0;

  pages.forEach(p => {
    if (String(p.id) === String(page.id)) {
      p.cooldownUntilMs = pageUntilMs;
      p.lastError = '[' + spamInfo.level + '] ' + reasonText;
    } else if (accUntilMs > 0 && p.sourceAccount && page.sourceAccount && p.sourceAccount === page.sourceAccount) {
      p.cooldownUntilMs = Math.max(Number(p.cooldownUntilMs || 0), accUntilMs);
      p.lastError = '[Bảo vệ nick mẹ ' + page.sourceAccount + '] Tạm nghỉ lây từ ' + page.name;
    }
  });
  saveWorkerPages(pages);

  const dispatchQ = getDispatchQueue();
  dispatchQ.forEach(item => {
    const targetP = pages.find(x => String(x.id) === String(item.pageId));
    if (targetP && Number(targetP.cooldownUntilMs || 0) > Number(item.dispatchAtMs || 0)) {
      item.dispatchAtMs = Number(targetP.cooldownUntilMs) + 5 * 60 * 1000;
    }
  });
  saveDispatchQueue(dispatchQ);
}

function handleClearCooldown(pageId) {
  const { pages } = getWorkerData();
  const nowMs = Date.now();
  pages.forEach(p => {
    if (!pageId || String(p.id) === String(pageId)) {
      p.cooldownUntilMs = 0;
      p.lastError = '';
    }
  });
  saveWorkerPages(pages);

  const dispatchQ = getDispatchQueue();
  let offset = 0;
  dispatchQ.forEach(item => {
    if (!pageId || String(item.pageId) === String(pageId)) {
      item.dispatchAtMs = nowMs + offset * 10 * 60 * 1000;
      offset++;
    }
  });
  saveDispatchQueue(dispatchQ);
  return { ok: true };
}

// ============================================================================
// 3. TRIGGER 24/24: QUÉT DRIVE 3-5 LẦN/NGÀY & TRẢ BÀI GIÃN CÁCH 10 PHÚT
// ============================================================================
function isTrigger247Active() {
  return ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'onTriggerTick');
}

function handleToggle247(enable) {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'onTriggerTick') ScriptApp.deleteTrigger(t);
  });
  if (enable) {
    ScriptApp.newTrigger('onTriggerTick').timeBased().everyMinutes(5).create();
  }
  return { ok: true, is247: isTrigger247Active() };
}

function shouldRunDriveScanNow(sys) {
  const raw = String(sys.scanTimes || '05:30, 10:30, 14:30, 18:30, 21:30');
  const times = raw.split(',')
    .map(s => s.trim())
    .filter(s => /^\d{1,2}:\d{2}$/.test(s))
    .map(s => {
      const parts = s.split(':');
      return ('0' + parts[0]).slice(-2) + ':' + ('0' + parts[1]).slice(-2);
    })
    .sort();

  if (!times.length) return false;

  const vnNow = new Date(Date.now() + 7 * 3600000);
  const todayStr = vnNow.toISOString().slice(0, 10);
  const nowMinutes = vnNow.getUTCHours() * 60 + vnNow.getUTCMinutes();

  const p = getProps();
  let doneMap = {};
  try { doneMap = JSON.parse(p.getProperty('W_SCAN_DONE') || '{}'); } catch (_) {}
  if (doneMap.date !== todayStr) doneMap = { date: todayStr, slots: {} };

  let triggered = false;
  for (let i = 0; i < times.length; i++) {
    const label = times[i];
    if (doneMap.slots[label]) continue;
    const parts = label.split(':');
    const slotMin = Number(parts[0]) * 60 + Number(parts[1]);
    // Hễ đã tới hoặc qua mốc giờ này trong ngày hôm nay mà chưa quét -> đánh dấu và quét bù ngay!
    if (nowMinutes >= slotMin) {
      doneMap.slots[label] = formatVnTime(new Date());
      triggered = true;
    }
  }
  if (triggered) {
    p.setProperty('W_SCAN_DONE', JSON.stringify(doneMap));
  }
  return triggered;
}

function onTriggerTick(props) {
  setActiveProps(props);
  const startMs = Date.now();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  let scanMs = 0, scanCount = 0, metaMs = 0, metaCount = 0;
  try {
    const { sys } = getWorkerData();
    if (sys.maintenanceMode) return;

    if (shouldRunDriveScanNow(sys)) {
      const tScan0 = Date.now();
      const sRes = enqueueDriveJobsForPages('', false);
      scanMs = Date.now() - tScan0;
      scanCount = (sRes && sRes.enqueued) ? sRes.enqueued : 1;
    }

    const tMeta0 = Date.now();
    const dRes = processDelayedDispatchQueue(startMs);
    metaMs = Date.now() - tMeta0;
    metaCount = (dRes && dRes.processed) ? dRes.processed : 0;
    if (metaCount === 0) metaMs = 0;
  } finally {
    lock.releaseLock();
    const totalMs = Date.now() - startMs;
    const note = (scanMs > 0 && metaCount > 0)
      ? ('Quét Drive + Gửi ' + metaCount + ' bài Meta')
      : (scanMs > 0 ? 'Quét thư mục Drive' : (metaCount > 0 ? ('Gửi ' + metaCount + ' bài lên Meta') : 'Nhịp kiểm tra 5p (không tải)'));
    recordQuotaDetail(totalMs, scanMs, scanCount, metaMs, metaCount, note);
  }
}

// ============================================================================
// 4. QUÉT HÀNG CHỜ DRIVE & XẾP LỊCH GIÃN CÁCH 10 PHÚT/BÀI THEO TỪNG PAGE
// ============================================================================
function driveApiGet(pathAndQuery) {
  const url = 'https://www.googleapis.com/drive/v3/' + pathAndQuery;
  const resp = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() >= 200 && resp.getResponseCode() < 300) {
    return JSON.parse(resp.getContentText() || '{}');
  }
  throw new Error('Drive API HTTP ' + resp.getResponseCode() + ': ' + resp.getContentText().slice(0, 150));
}

function listAllDriveItemsFast(q, fields) {
  const items = [];
  let pageToken = '';
  do {
    let qs = 'q=' + encodeURIComponent(q) +
             '&fields=' + encodeURIComponent('nextPageToken,files(' + fields + ')') +
             '&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true';
    if (pageToken) qs += '&pageToken=' + encodeURIComponent(pageToken);
    const data = driveApiGet('files?' + qs);
    if (Array.isArray(data.files)) items.push.apply(items, data.files);
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

function getQueueRootFolder(sys) {
  const fid = extractDriveFolderId(sys && sys.queueRootFolderId);
  if (fid) {
    try { return DriveApp.getFolderById(fid); } catch (_) {}
  }
  const it = DriveApp.getFoldersByName(QUEUE_ROOT_NAME);
  if (it.hasNext()) return it.next();
  throw new Error('Không tìm thấy thư mục "' + QUEUE_ROOT_NAME + '" trên Google Drive.');
}

function findChildFolderFast(parentId, targetName) {
  const cleanTarget = String(targetName || '').trim().toLowerCase();
  const q = "'" + parentId + "' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
  const folders = listAllDriveItemsFast(q, 'id,name');
  return folders.find(f => String(f.name || '').trim().toLowerCase() === cleanTarget) || null;
}

function parseFolderFilesByRule(fileItems, readTextFn) {
  const imgExts = ['.jpg', '.jpeg', '.png', '.webp'];
  const vidExts = ['.mp4', '.mov', '.m4v'];

  let pageFile = null;
  let contentFile = null;
  let priorityFile = null;
  const images = [];
  const videos = [];

  fileItems.forEach(item => {
    const name = String(item.name || '');
    if (name.startsWith('.')) return;
    const lower = name.toLowerCase();

    if (lower === 'facebook-page.txt') pageFile = item;
    else if (lower === 'noi-dung-bai-dang.txt') contentFile = item;
    else if (lower === 'priority.txt') priorityFile = item;
    else if (imgExts.some(ext => lower.endsWith(ext))) images.push(item);
    else if (vidExts.some(ext => lower.endsWith(ext))) videos.push(item);
  });

  images.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  videos.sort((a, b) => String(a.name).localeCompare(String(b.name)));

  return {
    targetPageName: pageFile ? String(readTextFn(pageFile) || '').trim() : '',
    caption: contentFile ? String(readTextFn(contentFile) || '').trim() : '',
    isPriority: !!priorityFile,
    images: images,
    videos: videos
  };
}

function scanSinglePageQueueFast(page, pageFolderId, maxInspectCount) {
  const qFolders = "'" + pageFolderId + "' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
  const allFolders = listAllDriveItemsFast(qFolders, 'id,name')
    .filter(f => !String(f.name || '').startsWith('.') && !String(f.name || '').startsWith('_'));

  if (!allFolders.length) return { pendingJobs: [], totalUnpostedCount: 0, usedSlotsByType: { REEL: {}, POST: {} } };

  const folderIdMap = {};
  allFolders.forEach(f => { folderIdMap[f.id] = true; });

  const qMarkers = "name = '" + MARKER_FILE_NAME + "' and trashed = false";
  const allMarkers = listAllDriveItemsFast(qMarkers, 'id,parents,modifiedTime');

  const postedFolderIds = {};
  const pageMarkerFiles = [];

  allMarkers.forEach(m => {
    if (Array.isArray(m.parents)) {
      let belongsToThisPage = false;
      m.parents.forEach(pid => {
        if (folderIdMap[pid]) {
          postedFolderIds[pid] = true;
          belongsToThisPage = true;
        }
      });
      if (belongsToThisPage) pageMarkerFiles.push(m);
    }
  });

  const unpostedFolders = allFolders
    .filter(f => !postedFolderIds[f.id])
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const inspectList = unpostedFolders.slice(0, maxInspectCount || 25);
  const pendingJobs = [];

  if (inspectList.length) {
    const filesByFolder = {};
    const smallBatch = 12;

    for (let i = 0; i < inspectList.length; i += smallBatch) {
      const slice = inspectList.slice(i, i + smallBatch);
      const parentsClause = slice.map(f => "'" + f.id + "' in parents").join(' or ');
      const qChildren = "(" + parentsClause + ") and trashed = false";
      const childFiles = listAllDriveItemsFast(qChildren, 'id,name,parents,mimeType');

      childFiles.forEach(cf => {
        (cf.parents || []).forEach(pid => {
          if (!filesByFolder[pid]) filesByFolder[pid] = [];
          filesByFolder[pid].push(cf);
        });
      });
    }

    const expectedPageNorm = String(page.name || '').trim().toLowerCase();

    inspectList.forEach(fObj => {
      const files = filesByFolder[fObj.id] || [];
      const parsed = parseFolderFilesByRule(files, (item) => {
        try { return DriveApp.getFileById(item.id).getBlob().getDataAsString('UTF-8'); } catch (_) { return ''; }
      });

      if (parsed.targetPageName && parsed.targetPageName.toLowerCase() !== expectedPageNorm) {
        return;
      }

      const isReelHint = /(^|[-_\s])reel(s)?($|[-_\s])/i.test(fObj.name);
      let mediaType = 'INVALID';
      if (parsed.videos.length > 0) mediaType = isReelHint ? 'REEL' : 'VIDEO';
      else if (parsed.images.length > 0) mediaType = 'IMAGE';

      const hasCaption = parsed.caption.length > 0;
      const ready = hasCaption && (
        (mediaType === 'IMAGE' && parsed.images.length >= 1 && parsed.images.length <= 10) ||
        ((mediaType === 'REEL' || mediaType === 'VIDEO') && parsed.videos.length >= 1)
      );

      if (ready) {
        pendingJobs.push({
          folderId: fObj.id,
          folderName: fObj.name,
          targetPageName: parsed.targetPageName || page.name,
          caption: parsed.caption,
          isPriority: parsed.isPriority,
          imageIds: parsed.images.map(x => x.id),
          videoIds: parsed.videos.map(x => x.id),
          mediaType: mediaType,
          ready: true
        });
      }
    });
  }

  pendingJobs.sort((a, b) => {
    if (a.isPriority !== b.isPriority) return a.isPriority ? -1 : 1;
    return String(a.folderName).localeCompare(String(b.folderName));
  });

  // Tách riêng slot đã sử dụng của REEL và POST (TEXT/IMAGE/VIDEO)
  const usedSlotsByType = { REEL: {}, POST: {} };
  pageMarkerFiles
    .sort((a, b) => String(b.modifiedTime || '').localeCompare(String(a.modifiedTime || '')))
    .slice(0, 35)
    .forEach(m => {
      try {
        const obj = JSON.parse(DriveApp.getFileById(m.id).getBlob().getDataAsString('UTF-8') || '{}');
        const slot = String(obj.ScheduledSlot || obj.scheduledSlot || '').trim();
        const mType = String(obj.MediaType || 'POST').toUpperCase();
        if (slot) {
          if (mType === 'REEL') usedSlotsByType.REEL[slot] = true;
          else usedSlotsByType.POST[slot] = true;
        }
      } catch (_) {}
    });

  return {
    pendingJobs: pendingJobs,
    totalUnpostedCount: unpostedFolders.length,
    usedSlotsByType: usedSlotsByType
  };
}

function enqueueDriveJobsForPages(onlyPageId, isManual) {
  const { pages, sys } = getWorkerData();
  const nowMs = Date.now();
  const activePages = pages.filter(p =>
    p.enabled &&
    p.token &&
    Number(p.cooldownUntilMs || 0) <= nowMs &&
    (!onlyPageId || String(p.id) === String(onlyPageId))
  );
  if (!activePages.length) return { enqueued: 0, details: ['Không có Page phù hợp đang BẬT (hoặc đang nghỉ phạt).'] };

  const queueRoot = getQueueRootFolder(sys);
  const dispatchQ = getDispatchQueue();
  const maxPerScan = Math.max(1, Math.min(10, Number(sys.maxJobsPerScan || 5)));
  const gapMs = Math.max(1, Number(sys.samePageGapMinutes || 10)) * 60 * 1000;
  let enqueuedTotal = 0;
  const details = [];

  activePages.forEach(page => {
    const pageFolderObj = findChildFolderFast(queueRoot.getId(), page.name);
    if (!pageFolderObj) return;

    const scan = scanSinglePageQueueFast(page, pageFolderObj.id, maxPerScan + 3);
    if (!scan.pendingJobs.length) return;

    const existingForPage = dispatchQ.filter(x => String(x.pageId) === String(page.id));
    let nextCallAtMs = nowMs;
    if (existingForPage.length) {
      const maxExisting = Math.max.apply(null, existingForPage.map(x => Number(x.dispatchAtMs || nowMs)));
      nextCallAtMs = Math.max(nowMs, maxExisting + gapMs);
    }

    const usedReelSlots = Object.assign({}, scan.usedSlotsByType.REEL);
    const usedPostSlots = Object.assign({}, scan.usedSlotsByType.POST);
    existingForPage.forEach(x => {
      if (!x.scheduledSlot) return;
      if (x.mediaType === 'REEL') usedReelSlots[x.scheduledSlot] = true;
      else usedPostSlots[x.scheduledSlot] = true;
    });

    let addedForThisPage = 0;
    for (let j = 0; j < scan.pendingJobs.length; j++) {
      if (addedForThisPage >= maxPerScan) break;
      const jobMeta = scan.pendingJobs[j];

      if (dispatchQ.some(x => String(x.folderId) === String(jobMeta.folderId))) continue;

      let slotStr = '';
      let scheduledAtMs = 0;

      if (!jobMeta.isPriority) {
        const isReel = (jobMeta.mediaType === 'REEL');
        const targetUsedMap = isReel ? usedReelSlots : usedPostSlots;
        const slotInfo = computeNextAvailableSlot(page, sys, targetUsedMap, jobMeta.mediaType);
        if (!slotInfo) {
          details.push(page.name + ': Hết slot khung giờ ' + (isReel ? 'Reels' : 'Bài viết') + ' trong 29 ngày');
          continue;
        }
        slotStr = slotInfo.slotStr;
        scheduledAtMs = slotInfo.scheduledDateObj.getTime();
        targetUsedMap[slotStr] = true;
      }

      dispatchQ.push({
        id: 'dq_' + Utilities.getUuid().slice(0, 8),
        pageId: String(page.id),
        pageName: page.name,
        folderId: jobMeta.folderId,
        folderName: jobMeta.folderName,
        mediaType: jobMeta.mediaType,
        isPriority: !!jobMeta.isPriority,
        scheduledSlot: slotStr,
        scheduledAtMs: scheduledAtMs,
        dispatchAtMs: nextCallAtMs
      });

      const callTimeVn = formatVnTime(new Date(nextCallAtMs)).slice(11, 16);
      details.push(page.name + ' [' + jobMeta.mediaType + '] ' + jobMeta.folderName + ' -> gọi Meta lúc ' + callTimeVn + (slotStr ? (' (hẹn FB: ' + slotStr + ')') : ' (đăng ngay)'));

      nextCallAtMs += gapMs;
      addedForThisPage++;
      enqueuedTotal++;
    }
  });

  saveDispatchQueue(dispatchQ);
  return { enqueued: enqueuedTotal, details: details };
}

function processDelayedDispatchQueue(startMs) {
  const t0 = startMs || Date.now();
  let dispatchQ = getDispatchQueue();
  if (!dispatchQ.length) return { processed: 0, details: [] };

  dispatchQ.sort((a, b) => Number(a.dispatchAtMs || 0) - Number(b.dispatchAtMs || 0));

  const nowMs = Date.now();
  const { sys } = getWorkerData();
  const gapMs = Math.max(1, Number(sys.samePageGapMinutes || 10)) * 60 * 1000;
  const pageExecutedInThisTick = {};
  let processed = 0;
  const details = [];
  const remaining = [];

  for (let i = 0; i < dispatchQ.length; i++) {
    const item = dispatchQ[i];
    const latestPages = getWorkerData().pages;
    const page = latestPages.find(p => String(p.id) === String(item.pageId));

    if (!page || !page.enabled || !page.token) continue;

    if (Number(page.cooldownUntilMs || 0) > nowMs) {
      item.dispatchAtMs = Number(page.cooldownUntilMs) + 5 * 60 * 1000;
      remaining.push(item);
      continue;
    }

    if (Number(item.dispatchAtMs || 0) > nowMs) {
      remaining.push(item);
      continue;
    }

    if (pageExecutedInThisTick[item.pageId]) {
      item.dispatchAtMs = nowMs + gapMs * pageExecutedInThisTick[item.pageId];
      pageExecutedInThisTick[item.pageId]++;
      remaining.push(item);
      continue;
    }

    if (Date.now() - t0 > MAX_RUN_MS) {
      remaining.push(item);
      continue;
    }

    try {
      const targetFolder = DriveApp.getFolderById(item.folderId);
      if (targetFolder.getFilesByName(MARKER_FILE_NAME).hasNext()) continue;

      const job = inspectJobFolder(targetFolder);
      if (!job || !job.ready) continue;

      let scheduledDateObj = item.scheduledAtMs ? new Date(item.scheduledAtMs) : null;
      let slotStr = item.scheduledSlot || '';

      if (scheduledDateObj && scheduledDateObj.getTime() - Date.now() < 12 * 60 * 1000) {
        const queueRoot = getQueueRootFolder(sys);
        const pageFolderObj = findChildFolderFast(queueRoot.getId(), page.name);
        const scan = pageFolderObj ? scanSinglePageQueueFast(page, pageFolderObj.id, 1) : { usedSlotsByType: { REEL: {}, POST: {} } };
        const usedMap = (job.mediaType === 'REEL') ? scan.usedSlotsByType.REEL : scan.usedSlotsByType.POST;
        const newSlot = computeNextAvailableSlot(page, sys, usedMap, job.mediaType);
        if (newSlot) {
          scheduledDateObj = newSlot.scheduledDateObj;
          slotStr = newSlot.slotStr;
        }
      }

      const pubRes = publishOrScheduleJobToMeta(page, job, scheduledDateObj);
      if (pubRes.success && pubRes.objectId) {
        writePublisherMarkerFile(targetFolder, page, job, pubRes.objectId, scheduledDateObj, slotStr);
        processed++;
        pageExecutedInThisTick[item.pageId] = 1;

        const nowVn = formatVnTime(new Date());
        const postUrl = buildFacebookObjectUrl(page.id, pubRes.objectId, job.mediaType);

        sendPublishLogToCenter(sys, {
          id: 'web_' + Utilities.getUuid().slice(0, 8),
          time: nowVn,
          date: nowVn.slice(0, 10),
          completedAt: nowVn,
          scheduledSlot: slotStr,
          pageId: page.id,
          pageName: page.name,
          postType: job.mediaType,
          postId: pubRes.objectId,
          postUrl: postUrl,
          folderName: job.folderName,
          caption: job.caption,
          status: 'POSTED',
          error: ''
        });

        details.push('✅ ' + page.name + ' [' + job.mediaType + '] -> ' + job.folderName + (slotStr ? (' (hẹn: ' + slotStr + ')') : ' (đăng ngay)'));
        Utilities.sleep(2000);
      } else {
        const errReason = pubRes.reason || 'Lỗi Meta';
        const spamCheck = detectMetaSpamError(errReason);

        if (spamCheck.isSpam) {
          applySpamCooldown(page, errReason, spamCheck);
          item.dispatchAtMs = Date.now() + spamCheck.cooldownHours * 3600 * 1000 + 5 * 60 * 1000;
          remaining.push(item);
          details.push('🛑 ' + page.name + ' DÍNH CHỐNG SPAM (' + spamCheck.level + ') -> Tự khóa tạm ' + spamCheck.cooldownHours + 'h: ' + errReason);
        } else {
          details.push('⚠️ ' + page.name + ' LỖI [' + job.folderName + ']: ' + errReason);
        }

        sendPublishLogToCenter(sys, {
          id: 'err_' + Utilities.getUuid().slice(0, 8),
          time: formatVnTime(new Date()),
          date: formatVnDate(new Date()),
          completedAt: formatVnTime(new Date()),
          scheduledSlot: slotStr,
          pageId: page.id,
          pageName: page.name,
          postType: job.mediaType,
          folderName: job.folderName,
          caption: job.caption,
          status: 'FAILED',
          error: errReason
        });
      }
    } catch (e) {
      details.push('⚠️ ' + item.pageName + ' NGOẠI LỆ [' + item.folderName + ']: ' + String(e.message || e));
    }
  }

  saveDispatchQueue(remaining);
  return { processed: processed, details: details };
}

function handleGetPageQueue(pageId) {
  if (!pageId) return { ok: false, error: 'Chưa truyền Page ID.' };
  const { pages, sys } = getWorkerData();
  const page = pages.find(p => String(p.id) === String(pageId));
  if (!page) return { ok: false, error: 'Không tìm thấy Page ID: ' + pageId };

  const queueRoot = getQueueRootFolder(sys);
  const pageFolderObj = findChildFolderFast(queueRoot.getId(), page.name);
  if (!pageFolderObj) {
    return {
      ok: true,
      pageId: String(page.id),
      pageName: page.name,
      folderFound: false,
      totalUnposted: 0,
      items: []
    };
  }

  const scan = scanSinglePageQueueFast(page, pageFolderObj.id, 25);
  const dispatchQ = getDispatchQueue();
  const tempUsedReel = Object.assign({}, scan.usedSlotsByType.REEL);
  const tempUsedPost = Object.assign({}, scan.usedSlotsByType.POST);

  const items = scan.pendingJobs.map(j => {
    const queuedItem = dispatchQ.find(x => String(x.folderId) === String(j.folderId));
    let nextSlotLabel = '';
    if (queuedItem) {
      const callTimeVn = formatVnTime(new Date(queuedItem.dispatchAtMs)).slice(5, 16);
      nextSlotLabel = '⏳ Chờ gọi Meta lúc ' + callTimeVn + (queuedItem.scheduledSlot ? (' → ' + queuedItem.scheduledSlot) : '');
    } else if (j.isPriority) {
      nextSlotLabel = '⚡ Ưu tiên (Đăng ngay)';
    } else {
      const targetMap = (j.mediaType === 'REEL') ? tempUsedReel : tempUsedPost;
      const nextSlot = computeNextAvailableSlot(page, sys, targetMap, j.mediaType);
      if (nextSlot) {
        targetMap[nextSlot.slotStr] = true;
        nextSlotLabel = nextSlot.slotStr;
      } else {
        nextSlotLabel = 'Hết slot trong 29 ngày';
      }
    }

    return {
      folderName: j.folderName,
      targetPageName: j.targetPageName,
      isPriority: j.isPriority,
      mediaType: j.mediaType,
      mediaCount: j.mediaType === 'IMAGE' ? j.imageIds.length : (j.videoIds.length || 0),
      caption: j.caption,
      nextSlot: nextSlotLabel
    };
  });

  return {
    ok: true,
    pageId: String(page.id),
    pageName: page.name,
    folderFound: true,
    totalUnposted: scan.totalUnpostedCount,
    items: items
  };
}

function handlePublishSingleJob(pageId, folderName, publishNow) {
  const { pages, sys } = getWorkerData();
  const page = pages.find(p => String(p.id) === String(pageId));
  if (!page) return { ok: false, error: 'Không tìm thấy Page.' };
  if (!page.token) return { ok: false, error: 'Page chưa có Access Token.' };

  const queueRoot = getQueueRootFolder(sys);
  const pageFolderObj = findChildFolderFast(queueRoot.getId(), page.name);
  if (!pageFolderObj) return { ok: false, error: 'Không tìm thấy thư mục "' + page.name + '" trên Drive.' };

  const targetFolderObj = findChildFolderFast(pageFolderObj.id, folderName);
  if (!targetFolderObj) return { ok: false, error: 'Không tìm thấy thư mục bài "' + folderName + '".' };

  const targetFolder = DriveApp.getFolderById(targetFolderObj.id);
  if (targetFolder.getFilesByName(MARKER_FILE_NAME).hasNext()) {
    return { ok: false, error: 'Bài này đã có file đánh dấu hoàn tất trước đó.' };
  }

  const job = inspectJobFolder(targetFolder);
  if (!job || !job.ready) {
    return { ok: false, error: 'Không đủ điều kiện đăng: ' + ((job && job.missingReason) || 'Thiếu nội dung (txt) hoặc ảnh/video.') };
  }

  let scheduledDateObj = null;
  let slotStr = '';

  if (!publishNow) {
    const scan = scanSinglePageQueueFast(page, pageFolderObj.id, 1);
    const usedMap = (job.mediaType === 'REEL') ? scan.usedSlotsByType.REEL : scan.usedSlotsByType.POST;
    const slotInfo = computeNextAvailableSlot(page, sys, usedMap, job.mediaType);
    if (!slotInfo) return { ok: false, error: 'Không còn khung giờ trống hợp lệ cho ' + (job.mediaType === 'REEL' ? 'Reels' : 'Bài viết') + '.' };
    scheduledDateObj = slotInfo.scheduledDateObj;
    slotStr = slotInfo.slotStr;
  }

  const pubRes = publishOrScheduleJobToMeta(page, job, scheduledDateObj);
  if (!pubRes.success || !pubRes.objectId) {
    const errReason = pubRes.reason || 'Meta từ chối yêu cầu.';
    const spamCheck = detectMetaSpamError(errReason);
    if (spamCheck.isSpam) applySpamCooldown(page, errReason, spamCheck);

    sendPublishLogToCenter(sys, {
      id: 'err_' + Utilities.getUuid().slice(0, 8),
      time: formatVnTime(new Date()),
      date: formatVnDate(new Date()),
      completedAt: formatVnTime(new Date()),
      scheduledSlot: slotStr,
      pageId: page.id,
      pageName: page.name,
      postType: job.mediaType,
      folderName: job.folderName,
      caption: job.caption,
      status: 'FAILED',
      error: errReason
    });

    return { ok: false, error: (spamCheck.isSpam ? ('[Chống spam - Tự nghỉ ' + spamCheck.cooldownHours + 'h] ') : '') + errReason };
  }

  writePublisherMarkerFile(targetFolder, page, job, pubRes.objectId, scheduledDateObj, slotStr);
  const nowVn = formatVnTime(new Date());
  const postUrl = buildFacebookObjectUrl(page.id, pubRes.objectId, job.mediaType);

  sendPublishLogToCenter(sys, {
    id: 'web_' + Utilities.getUuid().slice(0, 8),
    time: nowVn,
    date: nowVn.slice(0, 10),
    completedAt: nowVn,
    scheduledSlot: slotStr,
    pageId: page.id,
    pageName: page.name,
    postType: job.mediaType,
    postId: pubRes.objectId,
    postUrl: postUrl,
    folderName: job.folderName,
    caption: job.caption,
    status: 'POSTED',
    error: ''
  });

  return {
    ok: true,
    objectId: pubRes.objectId,
    scheduledSlot: slotStr,
    publishNow: publishNow
  };
}

function inspectJobFolder(folder) {
  const fileObjs = [];
  const filesIt = folder.getFiles();
  while (filesIt.hasNext()) {
    const f = filesIt.next();
    fileObjs.push({ name: f.getName(), file: f });
  }

  const parsed = parseFolderFilesByRule(fileObjs, (item) => {
    try { return item.file.getBlob().getDataAsString('UTF-8'); } catch (_) { return ''; }
  });

  const folderName = folder.getName();
  const isReelHint = /(^|[-_\s])reel(s)?($|[-_\s])/i.test(folderName);

  let mediaType = 'INVALID';
  if (parsed.videos.length > 0) mediaType = isReelHint ? 'REEL' : 'VIDEO';
  else if (parsed.images.length > 0) mediaType = 'IMAGE';

  const hasCaption = parsed.caption.length > 0;
  const ready = hasCaption && (
    (mediaType === 'IMAGE' && parsed.images.length >= 1 && parsed.images.length <= 10) ||
    ((mediaType === 'REEL' || mediaType === 'VIDEO') && parsed.videos.length >= 1)
  );

  let missingReason = '';
  if (!ready) {
    if (!hasCaption && parsed.videos.length === 0 && parsed.images.length === 0) {
      missingReason = 'Thiếu cả nội dung (noi-dung-bai-dang.txt) lẫn ảnh/video.';
    } else if (!hasCaption) {
      missingReason = 'Thiếu nội dung (file noi-dung-bai-dang.txt trống hoặc chưa có).';
    } else if (parsed.videos.length === 0 && parsed.images.length === 0) {
      missingReason = isReelHint
        ? 'Reels bắt buộc phải có file video (.mp4/.mov) đi kèm nội dung.'
        : 'Bài viết bắt buộc phải có ảnh (.jpg/.png/.webp) hoặc video đi kèm nội dung.';
    } else if (mediaType === 'IMAGE' && parsed.images.length > 10) {
      missingReason = 'Vượt quá 10 ảnh cho phép trên 1 bài viết (' + parsed.images.length + ' ảnh).';
    }
  }

  return {
    folder: folder,
    folderName: folderName,
    targetPageName: parsed.targetPageName,
    caption: parsed.caption,
    isPriority: parsed.isPriority,
    images: parsed.images.map(x => x.file),
    videos: parsed.videos.map(x => x.file),
    mediaType: mediaType,
    ready: ready,
    missingReason: missingReason
  };
}

// ============================================================================
// 5. TÍNH KHUNG GIỜ CỐ ĐỊNH RIÊNG CHO REELS & BÀI VIẾT
// ============================================================================
function computeNextAvailableSlot(page, sys, usedSlotsMap, mediaType) {
  const isReel = (String(mediaType || '').toUpperCase() === 'REEL');
  const rawSlots = isReel
    ? String(page.reelSlots || sys.defaultReelSlots || '07:30, 12:00, 19:30, 21:00')
    : String(page.postSlots || page.fixedSlots || sys.defaultFixedSlots || '06:00, 09:00, 11:30, 15:00, 17:30, 20:00');

  const slotTimes = rawSlots.split(',')
    .map(s => s.trim())
    .filter(s => /^\d{1,2}:\d{2}$/.test(s))
    .map(s => {
      const parts = s.split(':');
      return { h: Number(parts[0]), m: Number(parts[1]), label: ('0' + parts[0]).slice(-2) + ':' + ('0' + parts[1]).slice(-2) };
    })
    .sort((a, b) => (a.h * 60 + a.m) - (b.h * 60 + b.m));

  if (!slotTimes.length) return null;

  const nowMs = Date.now();
  const minLeadMs = 15 * 60 * 1000;
  const vnNow = new Date(nowMs + 7 * 3600000);
  const baseDateUtcMidnight = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate(), 0, 0, 0);

  for (let dayOffset = 0; dayOffset <= 28; dayOffset++) {
    const dayVnUtc = new Date(baseDateUtcMidnight + dayOffset * 86400000);
    const yyyy = dayVnUtc.getUTCFullYear();
    const mm = ('0' + (dayVnUtc.getUTCMonth() + 1)).slice(-2);
    const dd = ('0' + dayVnUtc.getUTCDate()).slice(-2);
    const datePrefix = yyyy + '-' + mm + '-' + dd;

    for (let k = 0; k < slotTimes.length; k++) {
      const st = slotTimes[k];
      const slotStr = datePrefix + ' ' + st.label + ':00';
      if (usedSlotsMap[slotStr]) continue;

      const slotUtcMs = Date.UTC(yyyy, dayVnUtc.getUTCMonth(), dayVnUtc.getUTCDate(), st.h - 7, st.m, 0);
      if (slotUtcMs - nowMs >= minLeadMs) {
        return {
          slotStr: slotStr,
          scheduledDateObj: new Date(slotUtcMs)
        };
      }
    }
  }
  return null;
}

// ============================================================================
// 6. GỌI META GRAPH API V26.0 (AN TOÀN BỘ NHỚ VỚI BLOB)
// ============================================================================
function publishOrScheduleJobToMeta(page, job, scheduledDateObj) {
  const token = String(page.token || '').trim();
  const pageId = String(page.id || '').trim();
  const isSched = (scheduledDateObj !== null && scheduledDateObj !== undefined);
  const unix = isSched ? Math.floor(scheduledDateObj.getTime() / 1000) : 0;

  if (job.mediaType === 'TEXT') {
    const fields = { message: job.caption };
    if (isSched) {
      fields.published = 'false';
      fields.unpublished_content_type = 'SCHEDULED';
      fields.scheduled_publish_time = String(unix);
    }
    const res = metaPostForm(pageId + '/feed', token, fields);
    return res.id
      ? { success: true, objectId: String(res.id) }
      : { success: false, reason: res.error || 'Lỗi đăng TEXT' };
  }

  if (job.mediaType === 'IMAGE') {
    const attached = [];
    for (let i = 0; i < job.images.length; i++) {
      const blob = job.images[i].getBlob();
      const up = metaPostMultipart(pageId + '/photos', token, { published: 'false' }, 'source', blob);
      if (!up.id) {
        return { success: false, reason: 'Upload ảnh ' + (i + 1) + ' thất bại: ' + (up.error || '') };
      }
      attached.push({ media_fbid: String(up.id) });
    }

    const fields = {
      message: job.caption || '',
      attached_media: JSON.stringify(attached)
    };
    if (isSched) {
      fields.published = 'false';
      fields.unpublished_content_type = 'SCHEDULED';
      fields.scheduled_publish_time = String(unix);
    }
    const feedRes = metaPostForm(pageId + '/feed', token, fields);
    return feedRes.id
      ? { success: true, objectId: String(feedRes.id) }
      : { success: false, reason: feedRes.error || 'Lỗi đăng IMAGE' };
  }

  if (job.mediaType === 'REEL') {
    const startRes = metaPostForm('me/video_reels', token, { upload_phase: 'start' });
    if (!startRes.video_id || !startRes.upload_url) {
      return { success: false, reason: 'REEL_START thất bại: ' + (startRes.error || '') };
    }
    const videoId = String(startRes.video_id);
    const uploadUrl = String(startRes.upload_url);
    if (!uploadUrl.startsWith('https://rupload.facebook.com')) {
      return { success: false, reason: 'Upload URL Reel không hợp lệ.' };
    }

    const videoFile = job.videos[0];
    const fileSize = videoFile.getSize();
    let upCode = 0;
    let upText = '';

    if (fileSize <= 48 * 1024 * 1024) {
      const upResp = UrlFetchApp.fetch(uploadUrl, {
        method: 'post',
        headers: {
          Authorization: 'OAuth ' + token,
          offset: '0',
          file_size: String(fileSize)
        },
        contentType: 'application/octet-stream',
        payload: videoFile.getBlob(),
        muteHttpExceptions: true
      });
      upCode = upResp.getResponseCode();
      upText = upResp.getContentText();
    } else {
      const prevAccess = videoFile.getSharingAccess();
      const prevPerm = videoFile.getSharingPermission();
      try {
        videoFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
        const directUrl = 'https://drive.usercontent.google.com/download?id=' + videoFile.getId() + '&export=download&confirm=t';
        const upResp = UrlFetchApp.fetch(uploadUrl, {
          method: 'post',
          headers: {
            Authorization: 'OAuth ' + token,
            file_url: directUrl
          },
          muteHttpExceptions: true
        });
        upCode = upResp.getResponseCode();
        upText = upResp.getContentText();
      } finally {
        try { videoFile.setSharing(prevAccess, prevPerm); } catch (_) {}
      }
    }

    if (upCode < 200 || upCode >= 300) {
      return { success: false, reason: 'REEL_UPLOAD HTTP ' + upCode + ': ' + upText.slice(0, 160) };
    }

    const finFields = {
      upload_phase: 'finish',
      video_id: videoId,
      video_state: isSched ? 'SCHEDULED' : 'PUBLISHED',
      description: job.caption || ''
    };
    if (isSched) finFields.scheduled_publish_time = String(unix);

    const finRes = metaPostForm('me/video_reels', token, finFields);
    return (finRes.success || finRes.id || upCode === 200)
      ? { success: true, objectId: videoId }
      : { success: false, reason: 'REEL_FINISH thất bại: ' + (finRes.error || '') };
  }

  if (job.mediaType === 'VIDEO') {
    const videoFile = job.videos[0];
    if (videoFile.getSize() > 48 * 1024 * 1024) {
      return { success: false, reason: 'Video thường vượt quá 48MB (giới hạn upload của Apps Script).' };
    }
    const blob = videoFile.getBlob();
    const vUrl = 'https://graph-video.facebook.com/' + GRAPH_API_VER + '/' + encodeURIComponent(pageId) + '/videos';
    const payload = {
      source: blob,
      description: job.caption || '',
      published: isSched ? 'false' : 'true'
    };
    if (isSched) payload.scheduled_publish_time = String(unix);

    const resp = UrlFetchApp.fetch(vUrl, {
      method: 'post',
      headers: { Authorization: 'Bearer ' + token },
      payload: payload,
      muteHttpExceptions: true
    });
    const d = safeParseJson(resp.getContentText());
    return d.id
      ? { success: true, objectId: String(d.id) }
      : { success: false, reason: (d.error && d.error.message) || ('VIDEO HTTP ' + resp.getResponseCode()) };
  }

  return { success: false, reason: 'Loại bài không hỗ trợ: ' + job.mediaType };
}

function metaPostForm(path, token, fieldsObj) {
  const url = 'https://graph.facebook.com/' + GRAPH_API_VER + '/' + path.replace(/^\/+/, '');
  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: { Authorization: 'Bearer ' + token },
    payload: fieldsObj,
    muteHttpExceptions: true
  });
  const d = safeParseJson(resp.getContentText());
  if (resp.getResponseCode() >= 200 && resp.getResponseCode() < 300 && !d.error) return d;
  return { error: (d.error && d.error.message) || ('HTTP ' + resp.getResponseCode()) };
}

function metaPostMultipart(path, token, fieldsObj, fileFieldName, fileBlob) {
  const url = 'https://graph.facebook.com/' + GRAPH_API_VER + '/' + path.replace(/^\/+/, '');
  const payload = Object.assign({}, fieldsObj);
  payload[fileFieldName] = fileBlob;
  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: { Authorization: 'Bearer ' + token },
    payload: payload,
    muteHttpExceptions: true
  });
  const d = safeParseJson(resp.getContentText());
  if (resp.getResponseCode() >= 200 && resp.getResponseCode() < 300 && !d.error) return d;
  return { error: (d.error && d.error.message) || ('HTTP ' + resp.getResponseCode()) };
}

// ============================================================================
// 7. GHI MARKER & GỬI LOG VỀ COMMAND CENTER
// ============================================================================
function writePublisherMarkerFile(folder, page, job, objectId, scheduledDateObj, slotStr) {
  const nowIso = new Date().toISOString();
  const isSched = !!scheduledDateObj;
  const marker = {
    SchemaVersion: 2,
    Status: 'Posted',
    PageId: String(page.id),
    PageName: String(page.name),
    JobId: job.folderName,
    JobName: job.folderName,
    Priority: job.isPriority ? 'URGENT' : 'NORMAL',
    MediaType: job.mediaType,
    FacebookObjectId: String(objectId),
    PostId: String(objectId),
    PublishedAtUtc: nowIso,
    ScheduledPublishAtUtc: isSched ? scheduledDateObj.toISOString() : '',
    ScheduledDate: slotStr ? slotStr.slice(0, 10) : '',
    ScheduledSlot: slotStr || '',
    PublishMode: isSched ? 'META_SCHEDULED' : 'DIRECT_PUBLISH',
    Source: 'GAS_WEB_WORKER'
  };
  folder.createFile(MARKER_FILE_NAME, JSON.stringify(marker, null, 2), MimeType.PLAIN_TEXT);
}

function sendPublishLogToCenter(sys, eventObj) {
  if (!sys || !sys.centerWebAppUrl) return;
  try {
    UrlFetchApp.fetch(sys.centerWebAppUrl, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        secret: WORKER_PIN,
        action: 'PUBLISH_LOG',
        event: eventObj
      }),
      muteHttpExceptions: true
    });
  } catch (_) {}
}

function buildFacebookObjectUrl(pageId, objectId, mediaType) {
  if (!objectId) return '';
  if (mediaType === 'REEL') return 'https://www.facebook.com/reel/' + objectId;
  if (String(objectId).indexOf('_') !== -1) return 'https://www.facebook.com/' + objectId;
  return 'https://www.facebook.com/' + pageId + '/posts/' + objectId;
}

// ============================================================================
// 8. CÁC HÀM PHỤC VỤ GIAO DIỆN CEO COMMAND CENTER
// ============================================================================
function handleGetFullState() {
  const { pages, sys } = getWorkerData();
  const q = getQuotaTracker();
  const usedMin = Math.round((q.usedMs / 60000) * 10) / 10;
  const remMin = Math.max(0, Math.round((90 - usedMin) * 10) / 10);
  const dispatchQ = getDispatchQueue();
  const nowMs = Date.now();

  const safePages = pages.map(p => {
    const cdMs = Number(p.cooldownUntilMs || 0);
    const isCooldown = cdMs > nowMs;
    const postSlotsStr = p.postSlots || p.fixedSlots || sys.defaultFixedSlots;
    const reelSlotsStr = p.reelSlots || sys.defaultReelSlots;
    return {
      id: p.id,
      name: p.name,
      group: p.group || 'Mặc định',
      sourceAccount: p.sourceAccount || 'Chưa gắn Account',
      aliases: p.aliases || '',
      enabled: !!p.enabled,
      isCooldown: isCooldown,
      cooldownUntilText: isCooldown ? formatVnTime(new Date(cdMs)).slice(5, 16) : '',
      lastError: isCooldown ? (p.lastError || '') : '',
      scheduleMode: 'FIXED_SLOTS',
      postSlots: postSlotsStr,
      reelSlots: reelSlotsStr,
      cycleStartTimes: postSlotsStr
    };
  });

  return {
    ok: true,
    storageId: getOrCreateStorageId(),
    is247: isTrigger247Active(),
    quota: {
      usedMin: usedMin,
      remMin: remMin,
      date: q.date,
      scanSec: Math.round((q.scanMs || 0) / 100) / 10,
      scanCount: q.scanCount || 0,
      metaSec: Math.round((q.metaMs || 0) / 100) / 10,
      metaCount: q.metaCount || 0,
      idleSec: Math.round((q.idleMs || 0) / 100) / 10,
      idleCount: q.idleCount || 0,
      recentRuns: q.recentRuns || []
    },
    pendingDispatchCount: dispatchQ.length,
    pages: safePages,
    sys: {
      saveHistoryToDrive: sys.saveHistoryToDrive !== false,
      maintenanceMode: !!sys.maintenanceMode,
      historyDriveFolderId: sys.queueRootFolderId || '',
      centerWebAppUrl: sys.centerWebAppUrl || '',
      scanTimes: sys.scanTimes || '05:30, 10:30, 14:30, 18:30, 21:30',
      maxJobsPerScan: sys.maxJobsPerScan || 5,
      samePageGapMinutes: sys.samePageGapMinutes || 10
    },
    doctor: []
  };
}

function handleAddPages(body) {
  const { pages } = getWorkerData();
  let added = 0;
  const errors = [];

  if (body.rawText) {
    const lines = String(body.rawText).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    lines.forEach(line => {
      const parts = line.split('|').map(s => s.trim());
      if (parts.length < 3) {
        errors.push('Dòng sai định dạng (cần ID|Tên|Token): ' + line.slice(0, 30));
        return;
      }
      const [id, name, token, group, aliases, acc] = parts;
      const idx = pages.findIndex(x => String(x.id) === String(id));
      const item = Object.assign(idx >= 0 ? pages[idx] : {}, {
        id: id,
        name: name,
        token: token,
        group: group || 'Mặc định',
        aliases: aliases || '',
        sourceAccount: acc || 'Nhập thủ công',
        enabled: true,
        cooldownUntilMs: 0,
        lastError: ''
      });
      if (idx >= 0) pages[idx] = item; else pages.push(item);
      added++;
    });
  } else if (body.metaToken) {
    let activeUserTok = String(body.metaToken).trim();
    const appId = String(body.appId || '').trim();
    const appSecret = String(body.appSecret || '').trim();

    // Nếu có App ID & App Secret -> Đổi User Token ngắn hạn sang Long-Lived Token để lấy Page Token VĨNH VIỄN
    if (appId && appSecret) {
      const exUrl = 'https://graph.facebook.com/' + GRAPH_API_VER + '/oauth/access_token' +
                    '?grant_type=fb_exchange_token' +
                    '&client_id=' + encodeURIComponent(appId) +
                    '&client_secret=' + encodeURIComponent(appSecret) +
                    '&fb_exchange_token=' + encodeURIComponent(activeUserTok);
      const exResp = UrlFetchApp.fetch(exUrl, { method: 'get', muteHttpExceptions: true });
      const exData = safeParseJson(exResp.getContentText());
      if (exData.access_token) {
        activeUserTok = String(exData.access_token).trim();
      } else {
        return {
          ok: false,
          error: 'Đổi token vĩnh viễn thất bại: ' + ((exData.error && exData.error.message) || 'Kiểm tra lại App ID / App Secret')
        };
      }
    }

    let accountLabel = String(body.accountName || '').trim();
    if (!accountLabel) {
      try {
        const meResp = UrlFetchApp.fetch('https://graph.facebook.com/' + GRAPH_API_VER + '/me?fields=id,name', {
          method: 'get',
          headers: { Authorization: 'Bearer ' + activeUserTok },
          muteHttpExceptions: true
        });
        const meData = safeParseJson(meResp.getContentText());
        if (meData.name) accountLabel = String(meData.name).trim();
      } catch (_) {}
    }
    if (!accountLabel) accountLabel = 'Account Meta';

    const url = 'https://graph.facebook.com/' + GRAPH_API_VER + '/me/accounts?fields=id,name,access_token&limit=100';
    const resp = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { Authorization: 'Bearer ' + activeUserTok },
      muteHttpExceptions: true
    });
    const d = safeParseJson(resp.getContentText());
    if (!d.data) return { ok: false, error: (d.error && d.error.message) || 'Không quét được Page từ Meta.' };

    d.data.forEach(pg => {
      const idx = pages.findIndex(x => String(x.id) === String(pg.id));
      const item = Object.assign(idx >= 0 ? pages[idx] : {}, {
        id: String(pg.id),
        name: String(pg.name),
        token: String(pg.access_token),
        group: (idx >= 0 && pages[idx].group) ? pages[idx].group : (body.groupName || 'Mặc định'),
        sourceAccount: accountLabel,
        enabled: true,
        cooldownUntilMs: 0,
        lastError: ''
      });
      if (idx >= 0) pages[idx] = item; else pages.push(item);
      added++;
    });
  }

  saveWorkerPages(pages);
  return { ok: true, added: added, errors: errors };
}

function handleBulkPageAction(body) {
  let { pages } = getWorkerData();
  const ids = (body.pageIds || []).map(String);
  const sub = String(body.subAction || '');

  if (sub === 'DELETE') {
    pages = pages.filter(p => ids.indexOf(String(p.id)) === -1);
  } else {
    pages.forEach(p => {
      if (ids.indexOf(String(p.id)) === -1) return;
      if (sub === 'TOGGLE') p.enabled = !p.enabled;
      if (sub === 'GROUP') p.group = String(body.value || 'Mặc định');
      if (sub === 'ACCOUNT') p.sourceAccount = String(body.value || 'Chưa gắn Account');
    });
  }
  saveWorkerPages(pages);
  return { ok: true };
}

function handleExportPages(pageIds) {
  const { pages } = getWorkerData();
  const ids = (pageIds || []).map(String);
  const exported = pages.filter(p => ids.indexOf(String(p.id)) !== -1);
  return { ok: true, storageId: getOrCreateStorageId(), pages: exported };
}

function handleImportPagesRaw(incomingPages) {
  const { pages } = getWorkerData();
  let imported = 0;
  (incomingPages || []).forEach(src => {
    if (!src || !src.id) return;
    const pid = String(src.id).trim();
    if (!pid) return;
    const idx = pages.findIndex(x => String(x.id).trim() === pid);
    const item = Object.assign(idx >= 0 ? pages[idx] : {}, {
      id: pid,
      name: String(src.name || ''),
      token: String(src.token || ''),
      group: String(src.group || 'Mặc định'),
      sourceAccount: String(src.sourceAccount || 'Chưa gắn Account'),
      aliases: String(src.aliases || ''),
      enabled: src.enabled !== false,
      postSlots: String(src.postSlots || src.fixedSlots || ''),
      reelSlots: String(src.reelSlots || ''),
      fixedSlots: String(src.postSlots || src.fixedSlots || '')
    });
    if (idx >= 0) pages[idx] = item; else pages.push(item);
    imported++;
  });
  saveWorkerPages(pages);
  return {
    ok: true,
    imported: imported,
    storageId: getOrCreateStorageId(),
    savedIds: pages.map(x => String(x.id).trim())
  };
}

function handleSavePageConfig(cfg) {
  const { pages } = getWorkerData();
  const p = pages.find(x => String(x.id) === String(cfg.id));
  if (!p) return { ok: false, error: 'Không tìm thấy Page.' };
  const postVal = String(cfg.postSlots !== undefined ? cfg.postSlots : (cfg.cycleStartTimes || '')).trim();
  const reelVal = String(cfg.reelSlots !== undefined ? cfg.reelSlots : (p.reelSlots || '')).trim();
  p.postSlots = postVal;
  p.fixedSlots = postVal;
  p.reelSlots = reelVal;
  saveWorkerPages(pages);
  return { ok: true };
}

function handleSaveSysSettings(newSys) {
  const { sys } = getWorkerData();
  if (newSys.historyDriveFolderId !== undefined) {
    sys.queueRootFolderId = extractDriveFolderId(newSys.historyDriveFolderId);
  }
  if (newSys.centerWebAppUrl !== undefined) {
    sys.centerWebAppUrl = String(newSys.centerWebAppUrl).trim();
  }
  if (newSys.scanTimes !== undefined) {
    sys.scanTimes = String(newSys.scanTimes).trim();
  }
  if (newSys.maxJobsPerScan !== undefined) {
    sys.maxJobsPerScan = Math.max(1, Math.min(10, Number(newSys.maxJobsPerScan || 5)));
  }
  if (newSys.samePageGapMinutes !== undefined) {
    sys.samePageGapMinutes = Math.max(1, Math.min(60, Number(newSys.samePageGapMinutes || 10)));
  }
  sys.maintenanceMode = !!newSys.maintenanceMode;
  saveWorkerSys(sys);
  return { ok: true };
}

function runWorkerDoctor() {
  const { pages, sys } = getWorkerData();
  const report = [];
  try {
    const qDir = getQueueRootFolder(sys);
    report.push({ name: 'Link / ID Thư mục Queue Drive', status: 'PASS', detail: 'Kết nối OK: ' + qDir.getName() + ' (ID: ' + qDir.getId() + ')' });
  } catch (e) {
    report.push({ name: 'Link / ID Thư mục Queue Drive', status: 'FAIL', detail: 'Lỗi truy cập Drive: ' + String(e.message || e) });
  }

  if (sys.centerWebAppUrl) {
    try {
      const ping = UrlFetchApp.fetch(sys.centerWebAppUrl, { method: 'get', muteHttpExceptions: true });
      const code = ping.getResponseCode();
      report.push({
        name: 'Link CEO Command Center (/exec)',
        status: (code >= 200 && code < 400) ? 'PASS' : 'FAIL',
        detail: (code >= 200 && code < 400) ? ('Thông suốt (HTTP ' + code + ')') : ('Lỗi phản hồi HTTP ' + code)
      });
    } catch (e) {
      report.push({ name: 'Link CEO Command Center (/exec)', status: 'FAIL', detail: 'Không gọi được URL: ' + String(e.message || e) });
    }
  } else {
    report.push({ name: 'Link CEO Command Center (/exec)', status: 'WARN', detail: 'Chưa gắn link /exec trung tâm' });
  }

  const activePages = pages.filter(p => p.enabled && p.token);
  if (activePages.length) {
    let okTok = 0;
    const badNames = [];
    activePages.slice(0, 10).forEach(pg => {
      try {
        const r = UrlFetchApp.fetch('https://graph.facebook.com/' + GRAPH_API_VER + '/' + encodeURIComponent(pg.id) + '?fields=id,name', {
          method: 'get',
          headers: { Authorization: 'Bearer ' + pg.token },
          muteHttpExceptions: true
        });
        if (r.getResponseCode() === 200) okTok++;
        else badNames.push(pg.name);
      } catch (_) { badNames.push(pg.name); }
    });
    report.push({
      name: 'Kết nối Meta Graph API (' + activePages.length + ' Page)',
      status: badNames.length ? 'FAIL' : 'PASS',
      detail: badNames.length ? ('Lỗi Token tại: ' + badNames.join(', ')) : ('Hợp lệ ' + okTok + '/' + Math.min(activePages.length, 10) + ' Page kiểm tra')
    });
  } else {
    report.push({ name: 'Kết nối Meta Graph API', status: 'WARN', detail: 'Chưa có Page nào đang BẬT có Token' });
  }

  const coolingCount = pages.filter(p => Number(p.cooldownUntilMs || 0) > Date.now()).length;
  report.push({
    name: 'Lịch quét & Trạng thái Chống spam',
    status: coolingCount ? 'WARN' : 'PASS',
    detail: 'Quét [' + sys.scanTimes + '] · ' + pages.filter(p => p.enabled).length + '/' + pages.length + ' Page BẬT' + (coolingCount ? (' (' + coolingCount + ' nghỉ phạt)') : '')
  });
  return report;
}

function formatVnTime(dateObj) {
  const d = new Date(dateObj.getTime() + 7 * 3600000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function formatVnDate(dateObj) {
  return formatVnTime(dateObj).slice(0, 10);
}

function safeParseJson(txt) {
  try { return JSON.parse(txt || '{}'); } catch (_) { return {}; }
}

function handleScanMetaOnly(body) {
  let activeUserTok = String(body.metaToken || '').trim();
  if (!activeUserTok) return { ok: false, error: 'Thiếu User Access Token.' };

  const appId = String(body.appId || '').trim();
  const appSecret = String(body.appSecret || '').trim();

  if (appId && appSecret) {
    const exUrl = 'https://graph.facebook.com/' + GRAPH_API_VER + '/oauth/access_token' +
                  '?grant_type=fb_exchange_token' +
                  '&client_id=' + encodeURIComponent(appId) +
                  '&client_secret=' + encodeURIComponent(appSecret) +
                  '&fb_exchange_token=' + encodeURIComponent(activeUserTok);
    const exResp = UrlFetchApp.fetch(exUrl, { method: 'get', muteHttpExceptions: true });
    const exData = safeParseJson(exResp.getContentText());
    if (exData.access_token) {
      activeUserTok = String(exData.access_token).trim();
    } else {
      return {
        ok: false,
        error: 'Đổi token vĩnh viễn thất bại: ' + ((exData.error && exData.error.message) || 'Kiểm tra lại App ID / App Secret')
      };
    }
  }

  let accountLabel = String(body.accountName || '').trim();
  if (!accountLabel) {
    try {
      const meResp = UrlFetchApp.fetch('https://graph.facebook.com/' + GRAPH_API_VER + '/me?fields=id,name', {
        method: 'get',
        headers: { Authorization: 'Bearer ' + activeUserTok },
        muteHttpExceptions: true
      });
      const meData = safeParseJson(meResp.getContentText());
      if (meData.name) accountLabel = String(meData.name).trim();
    } catch (_) {}
  }
  if (!accountLabel) accountLabel = 'Account Meta';

  const url = 'https://graph.facebook.com/' + GRAPH_API_VER + '/me/accounts?fields=id,name,access_token&limit=100';
  const resp = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + activeUserTok },
    muteHttpExceptions: true
  });
  const d = safeParseJson(resp.getContentText());
  if (!d.data) return { ok: false, error: (d.error && d.error.message) || 'Không quét được Page từ Meta.' };

  const scannedPages = d.data.map(pg => ({
    id: String(pg.id),
    name: String(pg.name),
    token: String(pg.access_token),
    sourceAccount: accountLabel
  }));

  return { ok: true, accountName: accountLabel, pages: scannedPages };
}

return { doGet: doGet, doPost: doPost, onTriggerTick: onTriggerTick };
