import './index.css';

// Served through the proxy in vite.config.ts
const API_BASE_URL = `/v1`;
// Laravel serves photos from its public storage, through the proxy in vite.config.ts
const LARAVEL_STORAGE = `/storage`;

// A weak line can leave a request hanging with no error, so every call has a limit.
// Uploads carry the photos and need longer on a slow line.
const JSON_TIMEOUT_MS = 20000;
const UPLOAD_TIMEOUT_MS = 120000;

// Phone camera photos are several MB each; the API takes at most 5MB per photo
const MAX_PHOTO_SIDE = 1600;
const PHOTO_QUALITY = 0.8;

const SAVED_ON_PHONE = 'Data dan gambar anda selamat disimpan di telefon ini.';
const KEPT_ON_SCREEN = 'Data masih ada di skrin ini. Jangan tutup aplikasi sehingga berjaya dihantar.';

// --- Helpers ---
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
));

// The officer's own calendar day, not UTC (Malaysia is UTC+8)
const localDate = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

let toastTimer;
const showToast = (message) => {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.remove('opacity-0', 'translate-y-4', 'pointer-events-none');
  toast.classList.add('opacity-100', 'translate-y-0');

  // A newer message restarts the timer instead of being hidden by the older one
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-4', 'pointer-events-none');
    toast.classList.remove('opacity-100', 'translate-y-0');
  }, 3500);
};

// --- Alert: a failure stays on screen until the officer answers it ---
const ALERT_TONES = {
  error: 'text-rose-500',
  warn: 'text-amber-500',
  info: 'text-indigo-500'
};

const hideAlert = () => {
  const modal = document.getElementById('alert-modal');
  modal?.classList.add('hidden');
  modal?.classList.remove('flex');
};

const showAlert = ({ title, message, icon = 'error', tone = 'error', safeText = null, retry = null }) => {
  const modal = document.getElementById('alert-modal');
  if (!modal) { showToast(`${title}. ${message}`); return; }

  document.getElementById('alert-title').textContent = title;
  document.getElementById('alert-message').textContent = message;
  const iconEl = document.getElementById('alert-icon');
  iconEl.textContent = icon;
  iconEl.className = `material-symbols-outlined text-[28px] ${ALERT_TONES[tone] || ALERT_TONES.error}`;

  const safeEl = document.getElementById('alert-safe');
  safeEl.textContent = safeText || '';
  safeEl.classList.toggle('hidden', !safeText);

  const okBtn = document.getElementById('alert-ok-btn');
  const retryBtn = document.getElementById('alert-retry-btn');
  okBtn.onclick = hideAlert;
  retryBtn.classList.toggle('hidden', !retry);
  retryBtn.onclick = retry ? () => { hideAlert(); retry(); } : null;

  modal.classList.remove('hidden');
  modal.classList.add('flex');
  if (tone === 'error') navigator.vibrate?.(200);
};

// --- Event log for the field pilot ---
// Failed sends and upload timings are kept on the phone and reported to the API when a call
// succeeds, so the timeouts and photo size can be tuned from real field data.
const EVENT_LOG_KEY = 'svrms_event_log';
const MAX_EVENTS = 200;

const readEventLog = () => JSON.parse(localStorage.getItem(EVENT_LOG_KEY) || '[]');

const logEvent = (entry) => {
  try {
    const log = readEventLog();
    log.push({
      at: new Date().toISOString(),
      online: navigator.onLine,
      network: navigator.connection?.effectiveType || null,
      ...entry
    });
    localStorage.setItem(EVENT_LOG_KEY, JSON.stringify(log.slice(-MAX_EVENTS)));
  } catch (err) {
    console.warn('Could not keep event:', err);
  }
};

let flushingEvents = false;
const flushEventLog = async () => {
  if (flushingEvents || !localStorage.getItem('svrms_token')) return;
  const sent = readEventLog();
  if (sent.length === 0) return;
  flushingEvents = true;
  try {
    await apiFetch('/client-logs', { method: 'POST', body: JSON.stringify({ entries: sent }), skipLog: true });
    // Events added while this was sending stay for the next report
    localStorage.setItem(EVENT_LOG_KEY, JSON.stringify(readEventLog().slice(sent.length)));
  } catch {
    // Kept for the next successful call
  } finally {
    flushingEvents = false;
  }
};

// --- API calls ---
// kind: offline | timeout | server | rejected | unauthorized
class ApiError extends Error {
  constructor(kind, message, { status = null, code = null, details = null } = {}) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const parseJson = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

// Turns a finished HTTP exchange into data or an ApiError
const readResponse = (status, text, endpoint) => {
  const data = parseJson(text);
  const ok = status >= 200 && status < 300;
  if (ok && data !== null) return data;
  // A proxy or gateway page (502/504 HTML) is not our API answering
  if (ok || data === null || status >= 500) {
    throw new ApiError('server', data?.error || `HTTP ${status}`, { status, code: data?.code });
  }
  if (status === 401 && endpoint !== '/auth/login') {
    throw new ApiError('unauthorized', 'Session expired', { status });
  }
  throw new ApiError('rejected', data.error || 'Request rejected', { status, code: data.code, details: data.details });
};

// Session expired: back to login. Forms kept on the phone are not touched.
const handleUnauthorized = () => {
  localStorage.removeItem('svrms_token');
  localStorage.removeItem('svrms_user');
  navigateTo('login');
  showAlert({
    title: 'Sesi tamat',
    message: 'Sila log masuk semula untuk meneruskan.',
    icon: 'lock',
    tone: 'warn',
    safeText: 'Borang yang belum dihantar tidak hilang.'
  });
};

const afterFailure = (err, endpoint, skipLog, extra = {}) => {
  if (!skipLog) {
    logEvent({ kind: err.kind, endpoint, status: err.status, code: err.code, message: String(err.message).slice(0, 300), ...extra });
  }
  if (err.kind === 'unauthorized') handleUnauthorized();
};

const authHeaders = () => {
  const token = localStorage.getItem('svrms_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const apiFetch = async (endpoint, options = {}) => {
  const { skipLog = false, timeout = JSON_TIMEOUT_MS, ...fetchOptions } = options;
  const headers = { ...fetchOptions.headers, ...authHeaders() };
  if (!(fetchOptions.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let text;
    let status;
    try {
      const response = await fetch(`${API_BASE_URL}${endpoint}`, { ...fetchOptions, headers, signal: controller.signal });
      status = response.status;
      text = await response.text();
    } catch (err) {
      // The message differs by browser: Chrome "Failed to fetch", Safari "Load failed"
      throw err.name === 'AbortError'
        ? new ApiError('timeout', 'Request timed out')
        : new ApiError('offline', 'No connection');
    }
    const data = readResponse(status, text, endpoint);
    if (!skipLog) flushEventLog();
    return data;
  } catch (err) {
    const apiErr = err instanceof ApiError ? err : new ApiError('server', err.message);
    // A lookup that finds nothing (e.g. no draft yet) is normal, not a failure worth reporting
    const expectedMiss = apiErr.status === 404 && (fetchOptions.method || 'GET') === 'GET';
    afterFailure(apiErr, endpoint, skipLog || expectedMiss);
    throw apiErr;
  } finally {
    clearTimeout(timer);
  }
};

// Upload through XHR: fetch cannot report upload progress
const apiUpload = (endpoint, formData, onProgress) => new Promise((resolve, reject) => {
  let bytes = 0;
  for (const [, value] of formData.entries()) {
    if (value instanceof Blob) bytes += value.size;
  }
  const started = Date.now();
  const fail = (err) => {
    afterFailure(err, endpoint, false, { ms: Date.now() - started, bytes });
    reject(err);
  };

  const xhr = new XMLHttpRequest();
  xhr.open('POST', `${API_BASE_URL}${endpoint}`);
  Object.entries(authHeaders()).forEach(([name, value]) => xhr.setRequestHeader(name, value));
  xhr.timeout = UPLOAD_TIMEOUT_MS;
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100));
  };
  xhr.onload = () => {
    try {
      const data = readResponse(xhr.status, xhr.responseText, endpoint);
      logEvent({ kind: 'upload_ok', endpoint, status: xhr.status, ms: Date.now() - started, bytes });
      flushEventLog();
      resolve(data);
    } catch (err) {
      fail(err);
    }
  };
  xhr.onerror = () => fail(new ApiError('offline', 'No connection'));
  xhr.ontimeout = () => fail(new ApiError('timeout', 'Request timed out'));
  xhr.send(formData);
});

const rejectedMessage = (err) => {
  if (err.code === 'LIMIT_FILE_SIZE') return 'Gambar terlalu besar untuk dihantar. Sila ambil semula gambar tersebut.';
  if (err.code === 'INVALID_FILE_TYPE') return 'Jenis fail gambar tidak disokong. Sila guna kamera telefon.';
  if (err.code === 'VALIDATION_ERROR') {
    const fields = (err.details || []).map((issue) => issue.path?.join('.')).filter(Boolean);
    return fields.length
      ? `Sila semak semula maklumat berikut: ${[...new Set(fields)].join(', ')}.`
      : 'Sebahagian maklumat tidak lengkap atau tidak sah. Sila semak semula.';
  }
  return err.message;
};

const describeError = (err) => {
  switch (err.kind) {
    case 'offline':
      return navigator.onLine
        ? { title: 'Tidak dapat menghubungi server', icon: 'signal_wifi_bad',
            message: 'Liputan internet mungkin terlalu lemah, atau server sedang tutup. Cuba lagi sebentar nanti.' }
        : { title: 'Tiada liputan internet', icon: 'signal_wifi_off',
            message: 'Telefon tiada sambungan internet. Cuba lagi bila ada liputan.' };
    case 'timeout':
      return { title: 'Sambungan terlalu perlahan', icon: 'network_check',
        message: 'Penghantaran mengambil masa terlalu lama dan telah dihentikan. Cuba lagi di kawasan liputan yang lebih baik.' };
    case 'server':
      return { title: 'Server bermasalah', icon: 'dns',
        message: 'Server tidak dapat memproses permintaan sekarang. Cuba lagi sebentar nanti. Jika berterusan, maklumkan pentadbir sistem.' };
    default:
      return { title: 'Data tidak diterima', icon: 'warning', message: rejectedMessage(err) };
  }
};

// Data refused by the server must be corrected, so it gets no retry and no "safe" note
const notifyFailure = (err, { safeText = null, retry = null } = {}) => {
  if (err.kind === 'unauthorized') return; // handleUnauthorized has already told the officer
  const recoverable = err.kind !== 'rejected';
  showAlert({
    ...describeError(err),
    tone: 'error',
    safeText: recoverable ? safeText : null,
    retry: recoverable ? retry : null
  });
};

// Disable buttons while a request runs, so a second tap cannot send it twice
const setBusy = (buttons, busy, label = null) => {
  buttons.forEach((btn) => {
    if (!btn) return;
    if (busy) {
      if (btn.dataset.idleHtml === undefined) btn.dataset.idleHtml = btn.innerHTML;
      btn.disabled = true;
      btn.classList.add('opacity-60');
      if (label) btn.textContent = label;
    } else {
      btn.disabled = false;
      btn.classList.remove('opacity-60');
      if (btn.dataset.idleHtml !== undefined) {
        btn.innerHTML = btn.dataset.idleHtml;
        delete btn.dataset.idleHtml;
      }
    }
  });
};

// --- Connection indicator ---
const updateNetStatus = () => {
  const el = document.getElementById('net-status');
  if (!el) return;
  el.textContent = navigator.onLine ? '● Dalam talian' : '● Tiada liputan';
  el.className = `text-[10px] font-bold ${navigator.onLine ? 'text-emerald-600' : 'text-rose-500'}`;
};
window.addEventListener('online', updateNetStatus);
window.addEventListener('offline', updateNetStatus);

// Navigation Variables
const screens = {
  login: document.getElementById('login-screen'),
  todo: document.getElementById('todo-screen'),
  registerSite: document.getElementById('register-site-screen'),
  siteVisit: document.getElementById('site-visit-screen'),
  review: document.getElementById('review-screen')
};

const navigateTo = (screenName) => {
  Object.values(screens).forEach(screen => screen?.classList.add('hidden'));
  if (screens[screenName]) {
    screens[screenName].classList.remove('hidden');
  }
  if (screenName === 'todo') updatePendingBanner();
};

// Application State
let currentApplicationId = null;
// "reference - title" of each task, to name a form kept on the phone
const taskLabels = {};

// Photos picked in the form, keyed by DB field name (photos_north, photos_south, photo_east, photo_west)
const directionPhotos = {};
// Photos still being compressed, so a save waits for them
const photoJobs = {};
// URLs of photos already saved in a draft, keyed by DB field name
const savedPhotoUrls = {};
// Object URLs made for previews, released when replaced
const previewUrls = {};

// Map: DB field name -> short alias used in HTML element IDs
const dirAlias = {
  photos_north: 'utara',
  photos_south: 'selatan',
  photo_east:   'timur',
  photo_west:   'barat'
};

// Map: site visit form element ID -> DB column
const visitFieldMap = {
  'visit-coordinates':    'location_data',
  'visit-finding-north':  'finding_north',
  'visit-findings-south': 'findings_south',
  'visit-findings-east':  'findings_east',
  'visit-finding-west':   'finding_west',
  'visit-activity':       'activity',
  'visit-facility':       'facility',
  'visit-entrance':       'entrance_way',
  'visit-parit':          'parit',
  'visit-tree':           'tree',
  'visit-topography':     'topography',
  'visit-zone':           'land_use_zone',
  'visit-density':        'density',
  'visit-anjakan':        'anjakan',
  'visit-social':         'social_facility'
};

// DB stores JSON e.g. '["photos/filename.jpg"]' or null; returns the first path
const firstPhotoPath = (value) => {
  let paths = value;
  if (typeof paths === 'string') {
    try { paths = JSON.parse(paths); } catch { paths = null; }
  }
  return Array.isArray(paths) && paths.length > 0 ? paths[0] : null;
};

// Draw a direction photo card: a photo from a saved draft can only be replaced, not removed
const renderDirectionPhoto = (dir, url, removable) => {
  const alias   = dirAlias[dir];
  const preview = document.getElementById(`preview-${alias}`);
  const img     = document.getElementById(`preview-${alias}-img`);
  const badge   = document.getElementById(`badge-${alias}`);
  if (previewUrls[dir] && previewUrls[dir] !== url) {
    URL.revokeObjectURL(previewUrls[dir]);
    delete previewUrls[dir];
  }
  if (img) img.src = url || '';
  preview?.classList.toggle('hidden', !url);
  preview?.querySelector('.photo-remove-btn')?.classList.toggle('hidden', !removable);
  badge?.classList.toggle('hidden', !url);
  badge?.classList.toggle('flex', Boolean(url));
};

const showPickedPhoto = (dir, file) => {
  const url = URL.createObjectURL(file);
  renderDirectionPhoto(dir, url, true);
  previewUrls[dir] = url;
};

const clearPickedPhoto = (dir) => {
  delete directionPhotos[dir];
  delete photoJobs[dir];
  const input = document.getElementById(`photo-${dirAlias[dir]}`);
  if (input) input.value = '';
};

// Shrink a camera photo to at most MAX_PHOTO_SIDE pixels as JPEG.
// On any failure the original is kept, so a photo is never lost to compression.
const compressPhoto = async (file) => {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', PHOTO_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    const name = `${(file.name || 'foto').replace(/\.[^.]+$/, '')}.jpg`;
    return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified });
  } catch (err) {
    console.warn('Could not compress photo:', err);
    logEvent({ kind: 'compress_failed', message: String(err?.message || err).slice(0, 300), bytes: file.size });
    return file;
  }
};

// Forms are shared between applications, so each must start empty
const resetSiteVisitForm = () => {
  [...Object.keys(visitFieldMap), 'visit-lot', 'visit-lembaran', 'visit-kategori', 'visit-status-tanah'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const road = document.getElementById('visit-recommend-road');
  if (road) road.checked = false;
  Object.keys(dirAlias).forEach(dir => {
    clearPickedPhoto(dir);
    delete savedPhotoUrls[dir];
    renderDirectionPhoto(dir, null, false);
  });
};

const REGISTER_FIELD_IDS = ['reg-mukim', 'reg-bp', 'reg-bpk', 'reg-lot', 'reg-kategori', 'reg-status-tanah', 'reg-lembaran', 'reg-luas', 'reg-google-lat'];

const resetRegisterSiteForm = () => {
  REGISTER_FIELD_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
};

// --- Register Site: Mukim, BP and BPK lists come from the database ---
const REFERENCES_KEY = 'svrms_references';
let bpkList = [];

// Keeps the placeholder option and replaces the rest
const fillSelect = (id, items) => {
  const select = document.getElementById(id);
  if (!select) return;
  select.length = 1;
  items.forEach(({ value, label }) => select.add(new Option(label, value)));
  select.value = '';
};

const fillBpkOptions = (bpId) => {
  fillSelect('reg-bpk', bpkList
    .filter(bpk => bpk.bp_id === bpId)
    .map(bpk => ({ value: bpk.id, label: `${bpk.id} - ${bpk.bpk_name}` })));
};

const loadReferences = async () => {
  let references;
  try {
    references = await apiFetch('/references');
    localStorage.setItem(REFERENCES_KEY, JSON.stringify(references));
  } catch (err) {
    if (err.kind === 'unauthorized') return;
    // Last good copy, so the form can still be filled in without coverage
    references = JSON.parse(localStorage.getItem(REFERENCES_KEY) || 'null');
    if (!references) {
      notifyFailure(err, { retry: loadReferences });
      return;
    }
  }

  bpkList = references.bpks;
  fillSelect('reg-mukim', references.mukims.map(m => ({ value: m.mukim_no, label: `${m.mukim_no} - ${m.mukim}` })));
  fillSelect('reg-bp', references.bps.map(bp => ({ value: bp.id, label: `${bp.id} - ${bp.bp_name}` })));
  fillBpkOptions('');
};

const resetReviewForm = () => {
  const content = document.getElementById('review-content');
  if (content) content.value = '';
  const recommendation = document.getElementById('review-recommendation');
  if (recommendation) recommendation.selectedIndex = 0;
  const checks = ['self-check-1', 'self-check-2', 'self-check-3'].map(id => document.getElementById(id));
  checks.forEach(el => { if (el) el.checked = false; });
  // Let the checklist listener refresh its progress bar and submit button
  checks[0]?.dispatchEvent(new Event('change'));
};

// --- Keep an open site visit form on the phone until the server has it ---
// Phones can discard the page while the camera is open, and the line can drop while sending,
// so unsent text and photos are kept locally. "dirty" means the server does not have them yet.
const VISIT_FORM_KEY = 'svrms_visit_form';

const openPhotoDb = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('svrms_photos', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('picked');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const withPhotoStore = async (mode, work) => {
  const db = await openPhotoDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('picked', mode);
    const request = work(tx.objectStore('picked'));
    tx.oncomplete = () => { db.close(); resolve(request.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
};

const keepPickedPhoto = (dir, file) =>
  withPhotoStore('readwrite', store => store.put(file, dir)).catch(err => console.warn('Could not keep photo:', err));

const forgetPickedPhoto = (dir) =>
  withPhotoStore('readwrite', store => store.delete(dir)).catch(err => console.warn('Could not forget photo:', err));

const forgetPickedPhotos = () =>
  withPhotoStore('readwrite', store => store.clear()).catch(err => console.warn('Could not forget photos:', err));

const readVisitState = () => JSON.parse(localStorage.getItem(VISIT_FORM_KEY) || 'null');

const saveVisitFormState = (dirty = true) => {
  if (!currentApplicationId || screens.siteVisit?.classList.contains('hidden')) return;
  const previous = readVisitState();
  const sameForm = previous && String(previous.applicationId) === String(currentApplicationId);
  const fields = {};
  Object.keys(visitFieldMap).forEach(id => { fields[id] = document.getElementById(id)?.value || ''; });
  localStorage.setItem(VISIT_FORM_KEY, JSON.stringify({
    applicationId: currentApplicationId,
    label: taskLabels[currentApplicationId] || (sameForm ? previous.label : null),
    fields,
    road: Boolean(document.getElementById('visit-recommend-road')?.checked),
    dirty: dirty || Boolean(sameForm && previous.dirty)
  }));
};

// The server now has everything in the form
const markVisitFormSent = () => {
  const state = readVisitState();
  if (state) localStorage.setItem(VISIT_FORM_KEY, JSON.stringify({ ...state, dirty: false }));
};

const clearVisitFormState = () => {
  localStorage.removeItem(VISIT_FORM_KEY);
  return forgetPickedPhotos();
};

const hasUnsentVisit = () => Boolean(readVisitState()?.dirty);

function updatePendingBanner() {
  const banner = document.getElementById('pending-visit-banner');
  if (!banner) return;
  const state = readVisitState();
  const show = Boolean(state?.dirty);
  banner.classList.toggle('hidden', !show);
  banner.classList.toggle('flex', show);
  if (show) {
    document.getElementById('pending-visit-text').textContent =
      `${state.label || `Permohonan #${state.applicationId}`} — disimpan di telefon, belum sampai ke server.`;
  }
}

const openSiteVisitForm = (applicationId) => {
  currentApplicationId = applicationId;
  resetSiteVisitForm();
  navigateTo('siteVisit');
  loadApplicationInfo(applicationId);
  loadSiteInfoToVisitForm(applicationId);
};

// Reopen the form kept on the phone, with its text and photos
const restoreVisitForm = async () => {
  const state = readVisitState();
  if (!state) return;

  openSiteVisitForm(state.applicationId);
  Object.entries(state.fields).forEach(([id, value]) => {
    const el = document.getElementById(id);
    if (el) el.value = value;
  });

  const dirs = Object.keys(dirAlias);
  const files = await Promise.all(dirs.map(dir => withPhotoStore('readonly', store => store.get(dir)).catch(() => null)));
  dirs.forEach((dir, i) => {
    if (!files[i]) return;
    directionPhotos[dir] = files[i];
    showPickedPhoto(dir, files[i]);
  });

  await loadSiteVisitDraft(state.applicationId);
  const road = document.getElementById('visit-recommend-road');
  if (road) road.checked = state.road;
};

// On start-up: reopen an unsent form, unless the task list shows the visit is no longer open.
// A list that failed to load proves nothing, so the form is then kept.
const resumeVisitForm = async (listLoaded) => {
  const state = readVisitState();
  if (!state) return;

  const stillOpen = document.querySelector(`.task-action-btn[data-id="${CSS.escape(String(state.applicationId))}"][data-process="register_site_visit"]`);
  if (listLoaded && !stillOpen) {
    await clearVisitFormState();
    updatePendingBanner();
    if (state.dirty) {
      showAlert({
        title: 'Lawatan sudah tidak terbuka',
        message: `${state.label || `Permohonan #${state.applicationId}`} sudah dihantar atau statusnya telah berubah, jadi borang di telefon tidak lagi diperlukan.`,
        icon: 'info',
        tone: 'info'
      });
    }
    return;
  }
  if (!state.dirty) {
    await clearVisitFormState();
    return;
  }
  await restoreVisitForm();
};

// Records queued by older versions of this app, which can no longer be sent
const warnAboutLegacyQueue = () => {
  const queue = JSON.parse(localStorage.getItem('svrms_offline_queue') || '[]');
  if (queue.length === 0) return;
  showAlert({
    title: 'Rekod lama belum dihantar',
    message: `Telefon ini ada ${queue.length} rekod luar talian daripada versi lama aplikasi yang tidak dapat dihantar lagi.\n\nJangan padam data pelayar. Sila maklumkan pentadbir sistem.`,
    icon: 'history',
    tone: 'warn'
  });
};

// Initialization
document.addEventListener('DOMContentLoaded', () => {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(err => console.log('SW error:', err));
  }
  updateNetStatus();

  // --- Auth Logic ---
  const loginForm = document.getElementById('login-form');
  const passwordInput = document.getElementById('password');
  const togglePasswordBtn = document.getElementById('toggle-password');

  if (togglePasswordBtn && passwordInput) {
    togglePasswordBtn.addEventListener('click', () => {
      const type = passwordInput.getAttribute('type') === 'password' ? 'text' : 'password';
      passwordInput.setAttribute('type', type);
      togglePasswordBtn.querySelector('span').textContent = type === 'password' ? 'visibility' : 'visibility_off';
    });
  }

  if (loginForm) {
    const loginBtn = loginForm.querySelector('button[type="submit"]');
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (loginBtn?.disabled) return;
      const username = document.getElementById('username').value;
      const password = passwordInput.value;

      setBusy([loginBtn], true);
      try {
        const data = await apiFetch('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
        localStorage.setItem('svrms_token', data.token);
        localStorage.setItem('svrms_user', JSON.stringify(data.user));
        showToast('Log masuk berjaya');
        const listLoaded = await loadTodoTasks();
        navigateTo('todo');
        await resumeVisitForm(listLoaded);
      } catch (err) {
        if (err.kind === 'rejected') {
          showAlert({
            title: 'Log masuk gagal',
            message: err.status === 400
              ? 'Sila masukkan emel yang sah sebagai nama pengguna.'
              : 'Emel atau kata laluan salah, atau akaun tidak aktif.',
            icon: 'person_off',
            tone: 'warn'
          });
        } else {
          notifyFailure(err, { retry: () => loginForm.requestSubmit() });
        }
      } finally {
        setBusy([loginBtn], false);
      }
    });
  }

  // Check if already logged in
  if (localStorage.getItem('svrms_token')) {
    loadTodoTasks().then(async (listLoaded) => {
      navigateTo('todo');
      warnAboutLegacyQueue();
      await resumeVisitForm(listLoaded);
    }).catch(() => navigateTo('login'));
  } else {
    navigateTo('login');
  }

  // --- Refresh Tasks ---
  const refreshBtn = document.getElementById('refresh-tasks-btn');
  refreshBtn?.addEventListener('click', async () => {
    const label = document.getElementById('refresh-tasks-label');
    refreshBtn.disabled = true;
    label.textContent = 'Memuatkan...';
    try {
      if (await loadTodoTasks()) showToast('Senarai tugasan dikemas kini');
    } catch (err) {
      // Session expired: apiFetch has already gone back to login
    } finally {
      refreshBtn.disabled = false;
      label.textContent = 'Refresh';
    }
  });

  // --- Logout Logic ---
  document.getElementById('logout-btn')?.addEventListener('click', () => {
    if (hasUnsentVisit() && !confirm('Ada lawatan yang belum dihantar ke server dan masih disimpan di telefon.\n\nJika log keluar, borang itu akan DIPADAM. Teruskan log keluar?')) {
      return;
    }
    clearVisitFormState();
    localStorage.removeItem('svrms_token');
    localStorage.removeItem('svrms_user');
    showToast('Log keluar berjaya');
    navigateTo('login');
  });

  // --- Back buttons ---
  const hasValue = (ids) => ids.some(id => document.getElementById(id)?.value?.trim());

  document.getElementById('back-to-todo')?.addEventListener('click', () => {
    if (hasValue(REGISTER_FIELD_IDS) && !confirm('Maklumat pendaftaran tapak yang belum dihantar akan hilang.\n\nKembali ke senarai tugasan?')) return;
    navigateTo('todo');
  });

  // An unsent visit form stays on the phone; the task list offers to resume it
  document.getElementById('back-from-visit')?.addEventListener('click', () => {
    if (hasUnsentVisit()) {
      showToast('Borang disimpan di telefon. Sambung dari senarai tugasan.');
    } else {
      clearVisitFormState();
    }
    navigateTo('todo');
  });

  document.getElementById('back-from-review')?.addEventListener('click', () => {
    if (hasValue(['review-content']) && !confirm('Ulasan yang belum dihantar akan hilang.\n\nKembali ke senarai tugasan?')) return;
    navigateTo('todo');
  });

  // --- Unsent visit banner ---
  document.getElementById('pending-visit-open-btn')?.addEventListener('click', () => restoreVisitForm());
  document.getElementById('pending-visit-discard-btn')?.addEventListener('click', async () => {
    if (!confirm('Buang borang lawatan yang belum dihantar? Teks dan gambar di telefon akan dipadam.')) return;
    await clearVisitFormState();
    updatePendingBanner();
  });

  // Keep what the officer types in the site visit form
  const visitScreen = document.getElementById('site-visit-screen');
  visitScreen?.addEventListener('input', () => saveVisitFormState(true));
  visitScreen?.addEventListener('change', () => saveVisitFormState(true));

  // --- Self-check checklist → gate submit button ---
  const SELF_CHECK_IDS = ['self-check-1', 'self-check-2', 'self-check-3'];
  const submitReviewBtn = document.getElementById('submit-review-btn');

  function updateChecklistState() {
    const checked = SELF_CHECK_IDS.filter(id => document.getElementById(id)?.checked).length;
    const total   = SELF_CHECK_IDS.length;
    const allDone = checked === total;

    // Progress bar
    const fill  = document.getElementById('checklist-progress-fill');
    const label = document.getElementById('checklist-progress-label');
    if (fill)  fill.style.width  = `${(checked / total) * 100}%`;
    if (label) {
      label.textContent = `${checked} / ${total}`;
      label.className = allDone
        ? 'text-[9px] font-bold text-emerald-600 shrink-0'
        : 'text-[9px] font-bold text-slate-400 shrink-0';
    }

    // Toggle button
    if (!submitReviewBtn) return;
    if (allDone) {
      submitReviewBtn.disabled = false;
      submitReviewBtn.className = 'w-full h-12 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-lg transition-all active:scale-[0.98] flex items-center justify-center gap-2 text-xs uppercase tracking-widest cursor-pointer';
      submitReviewBtn.querySelector('span').textContent = 'send';
    } else {
      submitReviewBtn.disabled = true;
      submitReviewBtn.className = 'w-full h-12 bg-slate-200 text-slate-400 font-bold rounded-xl shadow-sm transition-all flex items-center justify-center gap-2 text-xs uppercase tracking-widest cursor-not-allowed';
      submitReviewBtn.querySelector('span').textContent = 'lock';
    }
  }

  SELF_CHECK_IDS.forEach(id => {
    document.getElementById(id)?.addEventListener('change', updateChecklistState);
  });

  // Initialise state on load
  updateChecklistState();


  // --- Geolocation ---
  const getGPSLocation = (targetId) => {
    if (!navigator.geolocation) {
      showToast('Telefon ini tidak menyokong lokasi GPS');
      return;
    }

    showToast('Mendapatkan lokasi...');
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude } = position.coords;
        const coordsStr = `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`;
        const coordInput = document.getElementById(targetId);
        if (coordInput) {
          coordInput.value = coordsStr;
          saveVisitFormState(true);
          showToast('Lokasi dikemas kini');
        }
      },
      (error) => {
        showAlert({
          title: 'Lokasi tidak diperoleh',
          message: error.code === error.PERMISSION_DENIED
            ? 'Akses lokasi tidak dibenarkan. Sila benarkan lokasi untuk aplikasi ini dalam tetapan Chrome.'
            : 'Isyarat GPS lemah. Cuba lagi di kawasan terbuka, atau masukkan koordinat secara manual.',
          icon: 'location_off',
          tone: 'warn',
          retry: () => getGPSLocation(targetId)
        });
      },
      // A GPS fix in the field often takes longer than a few seconds
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  };

  document.getElementById('set-current-location-btn')?.addEventListener('click', () => getGPSLocation('visit-coordinates'));

  // --- Application Info Accordion toggle ---
  const appInfoToggle = document.getElementById('app-info-toggle');
  const appInfoBody   = document.getElementById('app-info-body');
  const appInfoChevron = document.getElementById('app-info-chevron');
  appInfoToggle?.addEventListener('click', () => {
    const isOpen = !appInfoBody.classList.contains('hidden');
    appInfoBody.classList.toggle('hidden', isOpen);
    appInfoChevron.style.transform = isOpen ? '' : 'rotate(180deg)';
    appInfoToggle.setAttribute('aria-expanded', String(!isOpen));
  });
  document.getElementById('reg-set-location-btn')?.addEventListener('click', () => getGPSLocation('reg-google-lat'));

  // --- Directional Camera Capture ---
  const setupPhotoCapture = (dir) => {
    const alias  = dirAlias[dir];
    const inputEl   = document.getElementById(`photo-${alias}`);
    const previewEl = document.getElementById(`preview-${alias}`);
    const imgEl     = document.getElementById(`preview-${alias}-img`);

    if (!inputEl || !previewEl || !imgEl) return;

    // Trigger file picker / camera on button click
    document.querySelectorAll(`.photo-capture-btn[data-target="photo-${alias}"]`).forEach(btn => {
      btn.addEventListener('click', () => inputEl.click());
    });

    // When a file is selected: compress, keep on the phone, show preview
    inputEl.addEventListener('change', () => {
      const file = inputEl.files[0];
      if (!file) return;

      const job = compressPhoto(file).then(async (photo) => {
        // A newer photo for this direction may have been picked meanwhile
        if (photoJobs[dir] !== job) return;
        directionPhotos[dir] = photo;
        delete photoJobs[dir];
        await keepPickedPhoto(dir, photo);
        showPickedPhoto(dir, photo);
        saveVisitFormState(true);
      });
      photoJobs[dir] = job;
    });
  };

  ['photos_north', 'photos_south', 'photo_east', 'photo_west'].forEach(setupPhotoCapture);

  // Remove photo handler (delegated)
  document.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('.photo-remove-btn');
    if (!removeBtn) return;
    const alias = removeBtn.getAttribute('data-dir'); // HTML still uses alias (utara etc.)
    // Find the DB field key from alias
    const dir = Object.keys(dirAlias).find(k => dirAlias[k] === alias);
    if (!dir) return;
    clearPickedPhoto(dir);
    forgetPickedPhoto(dir);
    // Fall back to the draft's saved photo, if any
    renderDirectionPhoto(dir, savedPhotoUrls[dir], false);
    saveVisitFormState(true);
  });

  // --- Form Actions ---

  // Register Site
  document.getElementById('reg-bp')?.addEventListener('change', (e) => fillBpkOptions(e.target.value));

  const registerBtn = document.getElementById('register-site-action-btn');
  const submitRegisterSite = async () => {
    if (registerBtn.disabled) return;
    // BPK is required: the sites table does not accept a site without one
    const required = ['reg-mukim', 'reg-bp', 'reg-bpk', 'reg-lot', 'reg-luas'];
    if (required.some(id => !document.getElementById(id).value.trim())) {
      showToast('Sila isi Mukim, BP, BPK, Lot dan Luas');
      return;
    }

    const payload = {
      application_id: currentApplicationId,
      mukim: document.getElementById('reg-mukim').value,
      bp: document.getElementById('reg-bp').value,
      bpk: document.getElementById('reg-bpk').value,
      lot: document.getElementById('reg-lot').value.trim(),
      kategori_tanah: document.getElementById('reg-kategori').value || 'NA',
      status_tanah: document.getElementById('reg-status-tanah').value || 'NA',
      lembaran: document.getElementById('reg-lembaran').value || 'NA',
      luas: parseFloat(document.getElementById('reg-luas').value) || 0,
      google_lat: document.getElementById('reg-google-lat').value || 'NA'
    };

    setBusy([registerBtn], true, 'Menghantar...');
    try {
      await apiFetch('/sites', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      showToast('Tapak berjaya didaftarkan');
      resetRegisterSiteForm();
      await loadTodoTasks();
      navigateTo('todo');
    } catch (err) {
      // A resend after a lost answer: the server already has it
      if (err.code === 'DUPLICATE_SITE') {
        showToast('Tapak ini sudah didaftarkan sebelum ini');
        resetRegisterSiteForm();
        await loadTodoTasks().catch(() => {});
        navigateTo('todo');
        return;
      }
      notifyFailure(err, { safeText: KEPT_ON_SCREEN, retry: submitRegisterSite });
    } finally {
      setBusy([registerBtn], false);
    }
  };
  registerBtn?.addEventListener('click', submitRegisterSite);

  // Site Visit
  const saveDraftBtn = document.getElementById('save-draft-btn');
  const saveBtn = document.getElementById('save-btn');
  let visitSending = false;

  const handleSiteVisitSubmit = async (action) => {
    if (visitSending) return;
    visitSending = true;
    const isSubmit = action === 'submit';
    const pressed = isSubmit ? saveBtn : saveDraftBtn;
    setBusy([saveBtn, saveDraftBtn], true);
    pressed.textContent = 'Menyedia gambar...';

    try {
      // Photos picked a moment ago may still be compressing
      await Promise.all(Object.values(photoJobs));
      saveVisitFormState(true);

      const user = JSON.parse(localStorage.getItem('svrms_user') || 'null');
      // Placeholders are for final submission only: a draft keeps blanks so it can be resumed
      const fieldValue = (id, placeholder = 'Tiada') => document.getElementById(id).value || (isSubmit ? placeholder : '');
      const payload = {
        application_id: currentApplicationId,
        officer_id: user?.user_id ?? '',
        visit_date: localDate(),
        recommend_road: document.getElementById('visit-recommend-road').checked ? 1 : 0,
        action
      };
      Object.entries(visitFieldMap).forEach(([id, column]) => {
        payload[column] = fieldValue(id, id === 'visit-coordinates' ? '0.00, 0.00' : 'Tiada');
      });

      // Create FormData to satisfy Multer backend
      const formData = new FormData();
      Object.keys(payload).forEach(key => formData.append(key, payload[key]));
      // Attach direction photos using DB column names
      Object.keys(dirAlias).forEach(dir => {
        if (directionPhotos[dir]) formData.append(dir, directionPhotos[dir], directionPhotos[dir].name);
      });

      pressed.textContent = 'Menghantar...';
      const saved = await apiUpload('/site-visits', formData, (pct) => {
        pressed.textContent = pct < 100 ? `Menghantar... ${pct}%` : 'Menunggu server...';
      });

      if (isSubmit) {
        showToast('Lawatan berjaya dihantar untuk ulasan');
        resetSiteVisitForm();
        await clearVisitFormState();
        await loadTodoTasks();
        navigateTo('todo');
      } else {
        showToast('Draf disimpan di server');
        // Picked photos are now on the server; don't upload them again on the next save
        await forgetPickedPhotos();
        Object.keys(dirAlias).forEach(dir => {
          clearPickedPhoto(dir);
          applySavedPhoto(dir, saved.photos?.[dir]);
        });
        markVisitFormSent();
      }
    } catch (err) {
      // The visit is past this stage, e.g. it was already submitted
      if (err.code === 'INVALID_STATUS') {
        await clearVisitFormState();
        showAlert({
          title: 'Lawatan tidak lagi boleh diubah',
          message: 'Lawatan ini sudah dihantar atau status permohonan telah berubah. Senarai tugasan akan dikemas kini.',
          icon: 'info',
          tone: 'info'
        });
        await loadTodoTasks().catch(() => {});
        navigateTo('todo');
        return;
      }
      notifyFailure(err, { safeText: SAVED_ON_PHONE, retry: () => handleSiteVisitSubmit(action) });
    } finally {
      visitSending = false;
      setBusy([saveBtn, saveDraftBtn], false);
    }
  };

  saveDraftBtn?.addEventListener('click', () => handleSiteVisitSubmit('draft'));
  saveBtn?.addEventListener('click', () => handleSiteVisitSubmit('submit'));

  // Review
  const submitReview = async () => {
    if (!submitReviewBtn || submitReviewBtn.disabled) return;
    const user = JSON.parse(localStorage.getItem('svrms_user') || 'null');
    const payload = {
      application_id: currentApplicationId,
      officer_id: user?.user_id ?? null,
      review_content: document.getElementById('review-content').value || 'Tiada Ulasan',
      recommendation: document.getElementById('review-recommendation').value || 'SUPPORTED',
      self_check_completed: true
    };

    setBusy([submitReviewBtn], true, 'Menghantar...');
    try {
      await apiFetch('/reviews', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      showToast('Ulasan dihantar kepada Penolong Pengarah');
      resetReviewForm();
      await loadTodoTasks();
      navigateTo('todo');
    } catch (err) {
      // A resend after a lost answer finds the application already past review
      if (err.code === 'INVALID_STATUS') {
        showAlert({
          title: 'Ulasan tidak dapat dihantar',
          message: 'Status permohonan telah berubah. Ulasan ini mungkin sudah diterima sebelum ini. Senarai tugasan akan dikemas kini.',
          icon: 'info',
          tone: 'info'
        });
        await loadTodoTasks().catch(() => {});
        navigateTo('todo');
        return;
      }
      notifyFailure(err, { safeText: KEPT_ON_SCREEN, retry: submitReview });
    } finally {
      setBusy([submitReviewBtn], false);
      // The checklist decides whether the button is usable, not the end of the request
      updateChecklistState();
    }
  };
  submitReviewBtn?.addEventListener('click', submitReview);
});

// --- Dynamic Rendering ---
// Returns whether the list was loaded. On failure the current list stays on screen.
async function loadTodoTasks() {
  const todoMain = document.querySelector('#todo-screen main');
  if (!todoMain) return false;
  const todoStatus = document.getElementById('todo-status');

  try {
    const data = await apiFetch('/todo');

    if (todoStatus) todoStatus.textContent = '';
    todoMain.innerHTML = '<h3 class="text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Today\'s Tasks</h3>';

    if (data.applications && data.applications.length > 0) {
      data.applications.forEach(app => {
        let badgeColor, badgeText, btnText, btnClass;

        if (app.process === 'register_site') {
          badgeColor = 'bg-indigo-50 text-indigo-700'; badgeText = 'Register Site';
          btnText = 'Register Site'; btnClass = 'bg-slate-900 text-white';
        } else if (app.process === 'register_site_visit') {
          badgeColor = 'bg-amber-50 text-amber-700'; badgeText = 'Site Visit';
          btnText = 'Register Site Visit'; btnClass = 'bg-slate-900 text-white';
        } else if (app.process === 'review') {
          badgeColor = 'bg-emerald-50 text-emerald-700'; badgeText = 'Review';
          btnText = 'Review Task'; btnClass = 'bg-slate-200 text-slate-600';
        } else {
          badgeColor = 'bg-slate-50 text-slate-700'; badgeText = 'Pending';
          btnText = 'View'; btnClass = 'bg-slate-200 text-slate-600';
        }

        taskLabels[app.application_id] = `${app.reference_no} - ${app.tajuk}`;

        // Values come from application records, so they are escaped before going into HTML
        const taskDiv = document.createElement('div');
        taskDiv.className = 'bg-white rounded-2xl p-4 border border-slate-200 shadow-sm flex flex-col gap-3';
        taskDiv.innerHTML = `
          <div class="flex-1 flex flex-col">
              <div>
                  <span class="px-2 py-0.5 rounded ${badgeColor} text-[9px] font-bold uppercase tracking-wider">${badgeText}</span>
                  <h4 class="text-sm font-bold text-slate-900 mt-1.5">${escapeHtml(app.reference_no)} - ${escapeHtml(app.tajuk)}</h4>
                  <p class="text-[11px] text-slate-500 mt-0.5">${escapeHtml(app.lokasi)}</p>
              </div>
              <button class="task-action-btn mt-4 ${btnClass} text-[11px] font-bold px-4 py-2 rounded-lg w-fit transition-transform active:scale-95" data-id="${escapeHtml(app.application_id)}" data-process="${escapeHtml(app.process)}">
                  ${btnText}
              </button>
          </div>
        `;
        todoMain.appendChild(taskDiv);
      });

      document.querySelectorAll('.task-action-btn').forEach(btn => {
        btn.addEventListener('click', () => openTask(btn.getAttribute('data-id'), btn.getAttribute('data-process')));
      });
    } else {
      todoMain.innerHTML += '<p class="text-xs text-slate-400">No pending tasks.</p>';
    }
    return true;
  } catch (err) {
    if (err.kind === 'unauthorized') throw err;
    if (todoStatus) {
      todoStatus.textContent = {
        offline: 'Tiada liputan. Senarai tugasan tidak dapat dimuatkan.',
        timeout: 'Sambungan terlalu perlahan. Cuba Refresh semula.',
        server: 'Server bermasalah. Cuba Refresh sebentar lagi.'
      }[err.kind] || 'Senarai tugasan tidak dapat dimuatkan. Cuba lagi.';
    }
    return false;
  }
}

async function openTask(applicationId, processName) {
  if (processName === 'register_site') {
    currentApplicationId = applicationId;
    resetRegisterSiteForm();
    navigateTo('registerSite');
    loadReferences();
  } else if (processName === 'register_site_visit') {
    const state = readVisitState();
    const sameForm = state && String(state.applicationId) === String(applicationId);
    if (sameForm) {
      await restoreVisitForm();
      return;
    }
    if (state?.dirty && !confirm(`${state.label || `Permohonan #${state.applicationId}`} belum dihantar dan masih disimpan di telefon.\n\nBuang borang itu dan buka permohonan ini?`)) {
      return;
    }
    await clearVisitFormState();
    openSiteVisitForm(applicationId);
    saveVisitFormState(false);
    loadSiteVisitDraft(applicationId);
  } else if (processName === 'review') {
    currentApplicationId = applicationId;
    resetReviewForm();
    navigateTo('review');
    loadReviewPhotos(applicationId);
  }
}

// --- Site Visit Screen: Load application info into accordion ---
async function loadApplicationInfo(applicationId) {
  if (!applicationId) return;

  // Reset fields to loading state
  ['ai-reference-no', 'ai-no-fail', 'ai-tajuk', 'ai-lokasi', 'ai-developer-name', 'ai-developer-address']
    .forEach(id => { const el = document.getElementById(id); if (el) el.textContent = '...'; });

  // Reset map link for new load
  const mapLink        = document.getElementById('view-map-link');
  const mapPlaceholder = document.getElementById('view-map-placeholder');
  if (mapLink) { mapLink.href = '#'; mapLink.classList.add('hidden'); mapLink.classList.remove('flex'); }
  if (mapPlaceholder) mapPlaceholder.classList.remove('hidden');

  // Collapse accordion on new load
  const body    = document.getElementById('app-info-body');
  const chevron = document.getElementById('app-info-chevron');
  const toggle  = document.getElementById('app-info-toggle');
  if (body) body.classList.add('hidden');
  if (chevron) chevron.style.transform = '';
  if (toggle) toggle.setAttribute('aria-expanded', 'false');

  try {
    const app = await apiFetch(`/applications/${applicationId}`);
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val || '—'; };
    set('ai-reference-no',       app.reference_no);
    set('ai-no-fail',            app.no_fail);
    set('ai-tajuk',              app.tajuk);
    set('ai-lokasi',             app.lokasi);
    set('ai-developer-name',     app.developer_name);
    set('ai-developer-address',  app.developer_address);
    if (app.reference_no) taskLabels[applicationId] = `${app.reference_no} - ${app.tajuk || ''}`;

    // Auto-expand accordion to surface the info
    if (body) body.classList.remove('hidden');
    if (chevron) chevron.style.transform = 'rotate(180deg)';
    if (toggle) toggle.setAttribute('aria-expanded', 'true');
  } catch (err) {
    ['ai-reference-no', 'ai-no-fail', 'ai-tajuk', 'ai-lokasi', 'ai-developer-name', 'ai-developer-address']
      .forEach(id => { const el = document.getElementById(id); if (el) el.textContent = '—'; });
    console.warn('Could not load application info:', err.message);
  }
}

// --- Site Visit Screen: Pre-fill MapInfo from registered site data ---
async function loadSiteInfoToVisitForm(applicationId) {
  if (!applicationId) return;
  try {
    const site = await apiFetch(`/sites/${applicationId}`);
    const fieldMap = {
      'visit-lot':          site.lot,
      'visit-lembaran':     site.lembaran,
      'visit-kategori':     site.kategori_tanah,
      'visit-status-tanah': site.status_tanah,
    };
    Object.entries(fieldMap).forEach(([id, value]) => {
      const el = document.getElementById(id);
      if (el && value) el.value = value;
    });

    // Google Maps link from coordinates stored in google_lat ("lat, lng" string)
    const mapLink        = document.getElementById('view-map-link');
    const mapPlaceholder = document.getElementById('view-map-placeholder');
    if (site.google_lat && site.google_lat.trim()) {
      const query = encodeURIComponent(site.google_lat.trim());
      if (mapLink) {
        mapLink.href = `https://www.google.com/maps/search/?api=1&query=${query}`;
        mapLink.classList.remove('hidden');
        mapLink.classList.add('flex');
      }
      if (mapPlaceholder) mapPlaceholder.classList.add('hidden');
    }
  } catch (err) {
    // Site may not exist yet or request failed; fields stay blank
    console.warn('Could not load site info:', err.message);
  }
}

// --- Site Visit Screen: Remember and show a photo saved on the server ---
function applySavedPhoto(dir, value) {
  const path = firstPhotoPath(value);
  if (path) savedPhotoUrls[dir] = `${LARAVEL_STORAGE}/${path}`;
  renderDirectionPhoto(dir, savedPhotoUrls[dir], false);
}

// --- Site Visit Screen: Resume a saved draft ---
async function loadSiteVisitDraft(applicationId) {
  if (!applicationId) return;
  try {
    const visit = await apiFetch(`/site-visits/${applicationId}`);
    // The officer may have opened another application while this was loading
    if (applicationId !== currentApplicationId) return;

    Object.entries(visitFieldMap).forEach(([id, column]) => {
      const el = document.getElementById(id);
      if (el && visit[column] && !el.value) el.value = visit[column];
    });
    const road = document.getElementById('visit-recommend-road');
    if (road) road.checked = Boolean(visit.recommend_road);
    Object.keys(dirAlias).forEach(dir => {
      // A photo picked while this was loading stays on screen
      const path = firstPhotoPath(visit[dir]);
      if (path) savedPhotoUrls[dir] = `${LARAVEL_STORAGE}/${path}`;
      if (!directionPhotos[dir] && !photoJobs[dir]) renderDirectionPhoto(dir, savedPhotoUrls[dir], false);
    });
  } catch (err) {
    // No draft yet (404) or request failed; the form stays blank
    console.warn('Could not load site visit draft:', err.message);
  }
}

// --- Review Screen: Load directional photos from site visit ---
const PHOTO_PLACEHOLDER_HTML = `
  <div class="photo-placeholder flex flex-col items-center gap-1 text-slate-300">
    <span class="material-symbols-outlined text-[28px]">add_a_photo</span>
    <span class="text-[8px] font-bold uppercase tracking-wider">Tiada foto</span>
  </div>`;

const PHOTO_BROKEN_HTML = `
  <div class="flex flex-col items-center gap-1 text-rose-300 p-2">
    <span class="material-symbols-outlined text-[24px]">broken_image</span>
    <span class="text-[8px] font-bold">Gagal dimuatkan</span>
  </div>`;

async function loadReviewPhotos(applicationId) {
  if (!applicationId) return;

  // Map: API field name -> photo slot element ID
  const dirMap = [
    { field: 'photos_north', slotId: 'photo-slot-north' },
    { field: 'photos_south', slotId: 'photo-slot-south' },
    { field: 'photo_east',   slotId: 'photo-slot-east'  },
    { field: 'photo_west',   slotId: 'photo-slot-west'  },
  ];

  // Reset all slots to placeholder first
  dirMap.forEach(({ slotId }) => {
    const slot = document.getElementById(slotId);
    if (slot) slot.innerHTML = PHOTO_PLACEHOLDER_HTML;
  });
  const countEl = document.getElementById('review-photo-count');
  if (countEl) countEl.textContent = '0/4 diambil';

  try {
    const visit = await apiFetch(`/site-visits/${applicationId}`);
    if (!visit) return;

    let captured = 0;

    dirMap.forEach(({ field, slotId }) => {
      const slot = document.getElementById(slotId);
      if (!slot) return;

      const path = firstPhotoPath(visit[field]);
      if (!path) return;

      captured++;
      const photoUrl = `${LARAVEL_STORAGE}/${path}`;
      const img = document.createElement('img');
      img.src = photoUrl;
      img.alt = `Foto ${field}`;
      img.className = 'w-full h-full object-cover cursor-pointer hover:opacity-90 transition-opacity';
      img.addEventListener('error', () => { slot.innerHTML = PHOTO_BROKEN_HTML; });
      img.addEventListener('click', () => {
        document.getElementById('lightbox-img').src = photoUrl;
        document.getElementById('photo-lightbox').classList.remove('hidden');
      });
      slot.replaceChildren(img);
    });

    if (countEl) {
      countEl.textContent = `${captured}/4 diambil`;
      if (captured === 4) {
        countEl.className = 'text-[9px] font-bold text-emerald-600 bg-emerald-50 rounded-full px-2 py-0.5';
      } else if (captured > 0) {
        countEl.className = 'text-[9px] font-bold text-amber-600 bg-amber-50 rounded-full px-2 py-0.5';
      } else {
        countEl.className = 'text-[9px] font-bold text-slate-400 bg-slate-100 rounded-full px-2 py-0.5';
      }
    }
  } catch (err) {
    console.warn('Could not load review photos:', err.message);
  }
}
