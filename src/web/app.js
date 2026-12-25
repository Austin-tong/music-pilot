const $ = (id) => document.getElementById(id);
const labels = { netease: '网易云', qq: 'QQ 音乐', soda: '汽水' };
const statusView = {
  synced: ['已同步', 'chip-ok', 'synced'],
  ready: ['待同步', 'chip-warn', 'pending'],
  ai: ['AI 优选', 'chip-ai', 'pending'],
  pending: ['处理中', 'chip-warn', 'pending'],
  checking: ['处理中', 'chip-warn', 'pending'],
  present: ['目标已有', 'chip-ok', 'present'],
  collected: ['已收藏', 'chip-ok', 'collected'],
  unmatched: ['暂未匹配', 'chip-skip', 'skipped'],
  skipped: ['已跳过', 'chip-skip', 'skipped'],
  suppressed: ['已忽略（你已取消喜欢）', 'chip-skip', 'suppressed'],
};
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const formatTime = (at) => Number.isFinite(at) && at > 0 && at <= 8.64e15 ? timeFormat.format(at) : '—';
const directionKey = (from, to) => `${from}:${to}`;
const directionLabel = (from, to) => `${labels[from]} → ${labels[to]}`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({ ok: false }));
  if (!res.ok || data.ok === false) throw new Error(data.error || '暂时无法完成，请再试一次。');
  return data;
}

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
let toastTimer;
function showToast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2600);
}

function applyTheme(dark) {
  document.body.classList.toggle('dark', dark);
  $('themeBtn').textContent = dark ? '☀ 浅色玻璃' : '◐ 深色玻璃';
  try { localStorage.setItem('musicpilot.theme', dark ? 'dark' : 'light'); } catch { /* 可不保存 */ }
}

let connections = [];
let sessions = [];
let platformCounts = {};
function renderPlatformCards() {
  for (const platform of Object.keys(labels)) {
    const status = connections.find((row) => row.platform === platform);
    const live = sessions.find((row) => row.platform === platform);
    const logged = status?.logged ?? live?.logged;
    const [text, tone] = logged === undefined ? ['待检查', 'muted']
      : !logged ? ['未登录', 'muted']
      : live?.expired || status?.online === false ? ['需重新连接', 'warn']
      : status?.online ? ['在线', 'ok'] : ['已登录', 'ok'];
    const badge = $('cardStatus-' + platform);
    badge.textContent = `● ${text}`;
    badge.className = `lg-pstatus ${tone}`;
    $('cardCount-' + platform).textContent = platformCounts[platform] ?? '—';
  }
}

async function refreshStatus(probe) {
  if ($('refresh').disabled) return;
  $('refresh').disabled = true;
  $('statusNote').textContent = probe ? '正在检查连接…' : '';
  try {
    const data = await api('/api/status' + (probe ? '?probe=1' : ''));
    connections = data.rows;
    renderPlatformCards();
    $('statusNote').textContent = probe ? '已更新连接状态。' : '';
  } catch {
    $('statusNote').textContent = '暂时无法检查连接。';
  } finally {
    $('refresh').disabled = false;
  }
}

async function refreshWatchState() {
  try {
    const data = await api('/api/watch-state?summary=1');
    sessions = data.sessions;
    renderPlatformCards();
    $('watchNote').textContent = data.lastWatchUpdate ? `上次更新 ${formatTime(data.lastWatchUpdate)}` : '暂无监听记录';
  } catch {
    $('watchNote').textContent = '暂时无法读取监听记录';
  }
}

/* 扫码登录与汽水收藏歌单 */
let loginTimer;
let loginTicker;
let loginSession;
let loginPlatform;
let loginSeq = 0;
let modalTrigger;

function stopLogin() {
  loginSeq += 1;
  clearTimeout(loginTimer);
  clearInterval(loginTicker);
  loginSession = null;
  $('loginState').textContent = '';
  $('qrBox').hidden = true;
  $('loginRetry').disabled = false;
}

function renderLoginState() {
  if (!loginSession) return;
  const seconds = Math.max(0, Math.ceil((loginSession.expiresAt - Date.now()) / 1000));
  if (seconds === 0) {
    stopLogin();
    $('loginMsg').textContent = '二维码已过期，请重新扫码。';
    return;
  }
  $('loginState').textContent = `二维码还有 ${seconds} 秒有效`;
}

async function pollLogin() {
  if (!loginSession) return;
  const seq = loginSeq;
  try {
    const poll = await post('/api/login/poll', { id: loginSession.id });
    if (seq !== loginSeq) return;
    if (poll.status === 'confirmed') {
      stopLogin();
      $('loginMsg').textContent = '登录成功。';
      invalidatePreview();
      if (loginPlatform === 'soda') await sodaRefresh();
      await Promise.all([refreshStatus(true), refreshWatchState()]);
      return;
    }
    if (poll.status === 'expired' || poll.status === 'failed') {
      stopLogin();
      $('loginMsg').textContent = '登录未完成，请重新扫码。';
      return;
    }
    $('loginMsg').textContent = poll.cooling ? '请求太频繁，稍等片刻会自动继续。'
      : poll.status === 'scanned' ? '已扫码，请在手机上确认。' : '请用手机扫描二维码。';
    loginTimer = setTimeout(pollLogin, Math.max(loginSession.intervalMs, poll.retryAfterMs || 0));
  } catch {
    if (seq !== loginSeq) return;
    stopLogin();
    $('loginMsg').textContent = '暂时无法登录，请重新扫码。';
  }
}

async function startLogin(platform) {
  stopLogin();
  const seq = loginSeq;
  $('loginRetry').disabled = true;
  $('loginMsg').textContent = '正在生成二维码…';
  try {
    const data = await post('/api/login/start', { platform });
    if (seq !== loginSeq) return;
    $('qr').src = data.image;
    $('qrBox').hidden = !data.image;
    $('loginMsg').textContent = '请用手机扫描二维码。';
    loginSession = { id: data.id, expiresAt: data.expiresAt, intervalMs: data.pollIntervalMs || 6000 };
    renderLoginState();
    if (!loginSession) return;
    loginTicker = setInterval(renderLoginState, 1000);
    loginTimer = setTimeout(pollLogin, loginSession.intervalMs);
  } catch {
    if (seq !== loginSeq) return;
    $('loginMsg').textContent = '暂时无法生成二维码，请再试一次。';
  } finally {
    if (seq === loginSeq) $('loginRetry').disabled = false;
  }
}

async function chooseSodaPlaylist(choice) {
  try {
    await post('/api/soda/select', choice);
    invalidatePreview();
    showToast('已确认汽水收藏歌单。');
    await sodaRefresh();
  } catch {
    $('sodaInfo').textContent = '无法确认此歌单，请刷新后再试。';
  }
}

async function sodaRefresh() {
  const info = $('sodaInfo');
  const table = $('sodaTable');
  info.textContent = '正在读取汽水歌单…';
  table.hidden = true;
  try {
    const data = await api('/api/soda/state');
    if (!data.logged) {
      info.textContent = '请先扫码登录汽水音乐。';
      return;
    }
    const active = data.selection?.kind === 'system' ? '系统「我喜欢」' : data.selection?.name;
    info.textContent = active ? `当前使用：${active}` : '尚未手动选择收藏歌单。';
    if (data.probe.ok && data.selection?.kind !== 'system') {
      const btn = el('button', 'lg-btn-soft small-btn', '使用系统「我喜欢」');
      btn.type = 'button';
      btn.addEventListener('click', () => void chooseSodaPlaylist({ kind: 'system' }));
      info.append(' ', btn);
    }
    const tbody = table.querySelector('tbody');
    tbody.replaceChildren();
    for (const candidate of data.candidates) {
      const tr = el('tr');
      const action = el('td');
      const btn = el('button', 'lg-btn-soft small-btn', candidate.suspect ? '确认是我的收藏歌单' : '使用此歌单');
      btn.type = 'button';
      btn.addEventListener('click', () => void chooseSodaPlaylist({ kind: 'playlist', id: candidate.id, verified: candidate.suspect }));
      action.append(btn);
      tr.append(el('td', '', candidate.name), el('td', '', candidate.trackCount ?? '—'), action);
      tbody.append(tr);
    }
    table.hidden = data.candidates.length === 0;
  } catch {
    info.textContent = '暂时无法读取汽水歌单，请重新连接后再试。';
  }
}

function openQrModal(platform, trigger) {
  modalTrigger = trigger;
  loginPlatform = platform;
  $('qrModalTitle').textContent = `${labels[platform]} · 扫码登录`;
  $('qrModalDesc').textContent = `打开手机上的${labels[platform]}，扫码确认登录。`;
  $('sodaBox').hidden = platform !== 'soda';
  $('qrModalBackdrop').classList.add('open');
  $('stage').inert = true;
  $('qrModalClose').focus();
  if (platform === 'soda') void sodaRefresh();
  void startLogin(platform);
}

function closeQrModal() {
  stopLogin();
  $('qrModalBackdrop').classList.remove('open');
  $('stage').inert = false;
  modalTrigger?.focus();
}

/* 大模型设置 */
let llmConfig;
let llmDefaults;
let llmPresets;
let editingId = '';
const llmInputs = {
  llmName: 'name', llmBase: 'baseUrl', llmModel: 'model', llmKey: 'apiKey',
  llmTimeout: 'timeoutMs', llmRetries: 'maxRetries',
};
function llmOptions(id, rows, placeholder, selected) {
  const select = $(id);
  select.replaceChildren(new Option(placeholder, ''));
  for (const row of rows) select.add(new Option(row.name || '未命名服务', row.id));
  select.value = selected || '';
}

const editingProvider = () => llmConfig?.providers.find((p) => p.id === editingId);
function renderLlm() {
  const provider = editingProvider();
  $('llmEnabled').checked = llmConfig.enabled;
  llmOptions('llmActive', llmConfig.providers, '未选择', llmConfig.activeId);
  llmOptions('llmEditing', llmConfig.providers, '未选择', editingId);
  llmOptions('llmPreset', llmPresets, '选择后填充', '');
  $('llmFields').hidden = !provider;
  $('llmDelete').disabled = $('llmTest').disabled = !provider;
  $('llmAdd').disabled = llmConfig.providers.length >= 20;
  for (const [id, key] of Object.entries(llmInputs)) {
    $(id).disabled = !provider;
    $(id).value = provider?.[key] ?? '';
  }
  $('llmKeyHint').textContent = provider?.keyMask
    ? `已保存 ${provider.keyMask}；留空保留。更换服务前请确认密钥适用。`
    : '未保存密钥；服务不需要密钥时可留空。';
}

function applyLlmView(data) {
  llmConfig = { ...data.config, providers: data.config.providers.map((p) => ({ ...p, keyMask: p.apiKey, apiKey: '' })) };
  llmDefaults = data.defaults;
  llmPresets = data.presets;
  if (!editingProvider()) editingId = llmConfig.activeId || llmConfig.providers[0]?.id || '';
  $('llmModelBadge').textContent = data.activeModel || '未启用';
  $('llmModelBadge').title = data.activeModel || '';
  renderLlm();
}

function llmMessage(text, state = '') {
  $('llmFeedback').textContent = text;
  $('llmFeedback').className = 'lg-feedback ' + state;
}

async function loadLlm() {
  try {
    applyLlmView(await api('/api/llm/config'));
    llmMessage('');
    $('llmControls').disabled = false;
  } catch {
    $('llmModelBadge').textContent = '暂时无法读取';
    llmMessage('暂时无法读取大模型设置。', 'bad');
  }
}

function providerPayload({ keyMask, hasKey, ...provider }) {
  return provider;
}

async function submitLlm(test) {
  $('llmControls').disabled = true;
  llmMessage(test ? '正在连接所选模型…' : '正在保存…');
  try {
    const body = test ? { provider: providerPayload(editingProvider()) }
      : { ...llmConfig, providers: llmConfig.providers.map(providerPayload) };
    const data = await post('/api/llm/' + (test ? 'test' : 'config'), body);
    if (!test) {
      applyLlmView(data);
      invalidatePreview();
    }
    llmMessage(test ? '连接成功。' : '设置已保存。', 'ok');
  } catch {
    llmMessage(test ? '连接失败，请检查服务地址、模型名称与密钥。' : '保存失败，请检查设置后再试。', 'bad');
  } finally {
    $('llmControls').disabled = false;
  }
}

function closeLlmModal() {
  $('llmModalBackdrop').classList.remove('open');
  $('stage').inert = false;
  $('openLlmBtn').focus();
}

function initLlmModal() {
  $('openLlmBtn').addEventListener('click', () => {
    $('llmModalBackdrop').classList.add('open');
    $('stage').inert = true;
    $('llmModalClose').focus();
  });
  $('llmModalClose').addEventListener('click', closeLlmModal);
  $('llmModalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('llmModalBackdrop')) closeLlmModal();
  });
  for (const [id, key] of Object.entries(llmInputs)) {
    $(id).addEventListener('input', () => {
      const input = $(id);
      const current = editingProvider();
      if (!current) return;
      current[key] = input.type === 'number' ? input.valueAsNumber : input.value;
      if (key === 'name') {
        llmOptions('llmActive', llmConfig.providers, '未选择', llmConfig.activeId);
        llmOptions('llmEditing', llmConfig.providers, '未选择', editingId);
      }
    });
  }
  $('llmEnabled').addEventListener('change', () => { llmConfig.enabled = $('llmEnabled').checked; });
  $('llmActive').addEventListener('change', () => { llmConfig.activeId = $('llmActive').value || null; });
  $('llmEditing').addEventListener('change', () => { editingId = $('llmEditing').value; renderLlm(); });
  $('llmPreset').addEventListener('change', () => {
    const preset = llmPresets.find((p) => p.id === $('llmPreset').value);
    const current = editingProvider();
    if (preset && current) {
      Object.assign(current, { name: preset.name, baseUrl: preset.baseUrl, model: preset.model });
      renderLlm();
    }
  });
  $('llmAdd').addEventListener('click', () => {
    editingId = crypto.randomUUID();
    llmConfig.providers.push({ ...llmDefaults, id: editingId, name: '新服务', protocol: 'openai-compatible', baseUrl: '', apiKey: '', model: '' });
    if (llmConfig.providers.length === 1) llmConfig.activeId = editingId;
    renderLlm();
    $('llmPreset').focus();
    llmMessage('新增服务尚未保存。');
  });
  $('llmDelete').addEventListener('click', () => {
    llmConfig.providers = llmConfig.providers.filter((p) => p.id !== editingId);
    if (llmConfig.activeId === editingId) {
      llmConfig.activeId = null;
      llmConfig.enabled = false;
    }
    editingId = llmConfig.providers[0]?.id || '';
    renderLlm();
    llmMessage('删除所选服务后，请保存设置。');
  });
  $('llmForm').addEventListener('submit', (event) => { event.preventDefault(); void submitLlm(false); });
  $('llmTest').addEventListener('click', () => { if ($('llmBase').reportValidity()) void submitLlm(true); });
}

/* 同一张表显示历史与本次检查结果。仅本次可同步的曲目可以勾选。 */
const PAGE_SIZE = 50;
let history = [];
let libraryTotal;
let recordsState = 'loading';
let lastPreview;
let previewSeq = 0;
let previewBusy = false;
let syncBusy = false;
let statusFilter = 'all';
let page = 0;
let pageReadyIds = [];
const selected = new Set();
const filterBtns = document.querySelectorAll('#statusFilters button');
const currentDirection = () => $('direction').value;
const previewMatches = () => lastPreview && currentDirection() === directionKey(lastPreview.from, lastPreview.to);

function note(text, tone = 'muted') {
  $('tableNote').textContent = text;
  $('tableNote').className = tone;
}

function setStatusFilter(filter) {
  statusFilter = filter;
  page = 0;
  for (const btn of filterBtns) btn.setAttribute('aria-pressed', String(btn.dataset.status === filter));
}

function rowStatus(row) {
  return statusView[row.status === 'present' && !row.to ? 'collected' : row.status] || statusView.skipped;
}

function previewRow(plan, item, prior) {
  const state = item.state;
  const status = state === 'ready' && item.reason?.startsWith('LLM 选曲') ? 'ai'
    : ({ done: 'synced', uncertain: 'unmatched', unresolved: 'skipped', blocked: 'checking' }[state] || state);
  const coverage = { ...prior?.coverage, [plan.from]: 'present' };
  if (['synced', 'present', 'pending', 'checking', 'suppressed'].includes(status)) coverage[plan.to] = status;
  return { ...item.source, id: `preview:${item.source.id}`, from: plan.from, to: plan.to, coverage,
    target: item.target || prior?.target, status, updatedAt: plan.now, selectable: state === 'ready', sourceId: item.source.id };
}

function tableRows() {
  if (!previewMatches()) return history;
  const replaced = new Set(lastPreview.items.map((item) => `sync:${lastPreview.scope}:${item.source.id}`));
  const previousById = new Map(history.filter((row) => replaced.has(row.id)).map((row) => [row.id, row]));
  return [
    ...lastPreview.items.map((item) => previewRow(lastPreview, item, previousById.get(`sync:${lastPreview.scope}:${item.source.id}`))),
    ...history.filter((row) => !replaced.has(row.id)),
  ];
}

function trackCell(track) {
  const cell = el('td', 'track-cell');
  if (!track) { cell.textContent = '—'; return cell; }
  const title = el('div', 'lg-t-title', track.title);
  const detail = el('div', 'lg-t-sub', [track.artist, track.album].filter(Boolean).join(' · '));
  title.title = title.textContent;
  detail.title = detail.textContent;
  cell.append(title, detail);
  return cell;
}

function renderRecord(row) {
  const tr = el('tr', row.selectable ? 'can-select' : '');
  const check = el('td', 'check-cell');
  if (row.selectable) {
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = selected.has(row.sourceId);
    cb.disabled = syncBusy;
    cb.dataset.trackId = row.sourceId;
    cb.setAttribute('aria-label', `选择 ${row.title}`);
    cb.addEventListener('change', () => {
      if (cb.checked) selected.add(row.sourceId);
      else selected.delete(row.sourceId);
      $('confirm').checked = false;
      updateActions();
    });
    check.append(cb);
  }
  const platforms = el('td');
  platforms.append(el('div', 'direction-label', row.from && row.to ? directionLabel(row.from, row.to) : '—'));
  const badges = el('div', 'platform-badges');
  for (const [platform, label] of Object.entries(labels)) {
    const status = row.coverage?.[platform];
    const covered = status === 'present' || status === 'synced';
    const badge = el('span', `lg-chip ${covered ? 'chip-ok' : status ? statusView[status]?.[1] || 'chip-skip' : 'chip-empty'}`,
      `${label} ${covered ? '✓' : status ? '·' : '–'}`);
    badge.title = `${label}：${status === 'present' ? '已收藏' : statusView[status]?.[0] || '暂无记录'}`;
    badge.setAttribute('aria-label', badge.title);
    badges.append(badge);
  }
  platforms.append(badges);
  const state = el('td');
  const [text, chip] = rowStatus(row);
  state.append(el('span', `lg-chip ${chip}`, text));
  const date = el('td', 'date-cell', formatTime(row.updatedAt));
  tr.append(check, trackCell(row), platforms, trackCell(row.target), state, date);
  return tr;
}

function updateActions() {
  $('previewBtn').disabled = !currentDirection() || previewBusy || syncBusy;
  $('previewBtn').textContent = previewBusy ? '正在检查…' : '检查差异';
  $('syncSelectedBtn').disabled = syncBusy || !previewMatches() || !selected.size || !$('confirm').checked;
  $('syncSelectedBtn').textContent = syncBusy ? '正在同步…' : selected.size ? `同步已选 (${selected.size})` : '同步已选';
  $('confirmLabel').hidden = !selected.size;
  $('confirm').disabled = syncBusy;
  const selectPage = $('selectPage');
  selectPage.hidden = !pageReadyIds.length;
  selectPage.disabled = syncBusy;
  const selectedOnPage = pageReadyIds.filter((id) => selected.has(id)).length;
  selectPage.checked = selectedOnPage > 0 && selectedOnPage === pageReadyIds.length;
  selectPage.indeterminate = selectedOnPage > 0 && !selectPage.checked;
}

function renderTable() {
  const direction = currentDirection();
  const query = $('recordSearch').value.trim().normalize('NFKC').toLowerCase();
  const byDirection = tableRows().filter((row) => !direction || direction === directionKey(row.from, row.to));
  const counts = { synced: 0, pending: 0, skipped: 0, suppressed: 0 };
  for (const row of byDirection) {
    const category = rowStatus(row)[2];
    if (Object.hasOwn(counts, category)) counts[category] += 1;
  }
  $('statTracks').textContent = libraryTotal ?? '—';
  $('statSynced').textContent = counts.synced;
  $('statPending').textContent = counts.pending;
  $('statSkipped').textContent = counts.skipped;
  const rows = byDirection.filter((row) => (
    (statusFilter === 'all' || rowStatus(row)[2] === statusFilter) &&
    (!query || `${row.title} ${row.artist}`.normalize('NFKC').toLowerCase().includes(query))
  ));
  page = Math.max(0, Math.min(page, Math.ceil(rows.length / PAGE_SIZE) - 1));
  const start = page * PAGE_SIZE;
  const visible = rows.slice(start, start + PAGE_SIZE);
  pageReadyIds = visible.filter((row) => row.selectable).map((row) => row.sourceId);
  const tbody = $('recordsBody');
  if (visible.length) tbody.replaceChildren(...visible.map(renderRecord));
  else {
    const tr = el('tr');
    const message = recordsState === 'loading' ? '正在读取记录…' : recordsState === 'error' ? '无法读取同步记录，请刷新重试。'
      : byDirection.length ? '没有符合当前筛选的记录。' : direction ? '这个方向暂无记录。可以检查差异，看看哪些歌可以同步。'
      : '还没有同步记录。连接音乐平台后，选择一个方向检查差异。';
    const td = el('td', 'empty-records', message);
    td.colSpan = 6;
    tr.append(td);
    tbody.replaceChildren(tr);
  }
  $('recordCount').textContent = rows.length ? `第 ${start + 1}–${start + visible.length} 条 / 共 ${rows.length} 条` : '0 条记录';
  $('prevPage').disabled = page === 0;
  $('nextPage').disabled = start + PAGE_SIZE >= rows.length;
  updateActions();
}

async function refreshRecords() {
  if ($('recordsRefresh').disabled) return;
  $('recordsRefresh').disabled = true;
  try {
    const data = await api('/api/records');
    history = data.records;
    libraryTotal = data.library.total;
    platformCounts = data.library.byPlatform;
    recordsState = 'loaded';
    renderPlatformCards();
  } catch {
    recordsState = 'error';
    if (history.length) showToast('刷新失败，仍显示上次读取的记录。');
  } finally {
    $('recordsRefresh').disabled = false;
    renderTable();
  }
}

function invalidatePreview() {
  previewSeq += 1;
  previewBusy = false;
  lastPreview = null;
  selected.clear();
  $('confirm').checked = false;
  page = 0;
  note(currentDirection() ? '点击「检查差异」查看这个方向可以同步的歌曲。' : '选择一个方向即可检查差异。');
  renderTable();
}

async function runPreview() {
  const direction = currentDirection();
  if (!direction || syncBusy) return;
  invalidatePreview();
  const seq = previewSeq;
  const [from, to] = direction.split(':');
  previewBusy = true;
  note('正在检查两边的收藏，还不会更改任何歌曲。');
  updateActions();
  try {
    const { plan } = await post('/api/preview', { from, to });
    if (seq !== previewSeq || direction !== currentDirection()) return;
    if (plan.from !== from || plan.to !== to) throw new Error('方向不一致');
    lastPreview = plan;
    const ready = plan.items.filter((item) => item.state === 'ready').length;
    setStatusFilter(ready ? 'pending' : 'all');
    note(ready ? `找到 ${ready} 首可同步的歌曲。选中后勾选「确认同步」，只会新增收藏。` : '检查完成，没有可同步的歌曲。');
  } catch {
    if (seq === previewSeq) note('检查失败。请检查两边的登录状态；如果使用汽水，请先确认收藏歌单。', 'bad');
  } finally {
    if (seq === previewSeq) {
      previewBusy = false;
      renderTable();
    }
  }
}

async function runSync() {
  if (syncBusy || !previewMatches() || !$('confirm').checked) return;
  const { from, to, items } = lastPreview;
  const only = items.filter((item) => item.state === 'ready' && selected.has(item.source.id)).map((item) => item.source.id);
  if (!only.length) return;
  syncBusy = true;
  invalidatePreview();
  const seq = previewSeq;
  setStatusFilter('all');
  note(`正在同步 ${only.length} 首歌曲…`);
  renderTable();
  try {
    const { report } = await post('/api/sync', { from, to, confirm: true, only });
    const synced = report.written.length + report.confirmedByReadback.length;
    const summary = `已同步 ${synced} 首，处理中 ${report.pending.length + (report.checking?.length || 0)} 首。`;
    const message = report.aborted ? `同步未能完成。${summary} 请检查平台连接后再试。` : `同步完成。${summary}`;
    if (seq === previewSeq) note(message, report.aborted ? 'bad' : 'ok');
    showToast(message);
  } catch {
    const message = '未能确认同步结果。请刷新记录并检查差异，再决定是否同步。';
    if (seq === previewSeq) note(message, 'bad');
    showToast(message);
  } finally {
    syncBusy = false;
    renderTable();
    await refreshRecords();
  }
}

async function loadDirections() {
  try {
    const { directions } = await api('/api/directions');
    for (const { from, to } of directions) $('direction').add(new Option(directionLabel(from, to), directionKey(from, to)));
  } catch {
    note('暂时无法读取同步方向，请重新打开页面。', 'bad');
  }
}

let dark = false;
try { dark = localStorage.getItem('musicpilot.theme') === 'dark'; } catch { /* 默认浅色 */ }
applyTheme(dark);
$('themeBtn').addEventListener('click', () => applyTheme(!document.body.classList.contains('dark')));
initLlmModal();
for (const card of document.querySelectorAll('[data-platform-card]')) {
  card.addEventListener('click', () => openQrModal(card.dataset.platformCard, card));
}
$('qrModalClose').addEventListener('click', closeQrModal);
$('qrModalBackdrop').addEventListener('click', (event) => { if (event.target === $('qrModalBackdrop')) closeQrModal(); });
$('loginRetry').addEventListener('click', () => void startLogin(loginPlatform));
$('sodaRefresh').addEventListener('click', () => void sodaRefresh());
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if ($('qrModalBackdrop').classList.contains('open')) closeQrModal();
  else if ($('llmModalBackdrop').classList.contains('open')) closeLlmModal();
});
$('refresh').addEventListener('click', () => void refreshStatus(true));
$('recordsRefresh').addEventListener('click', () => { void refreshRecords(); void refreshWatchState(); });
$('direction').addEventListener('change', () => { setStatusFilter('all'); invalidatePreview(); });
for (const btn of filterBtns) btn.addEventListener('click', () => { setStatusFilter(btn.dataset.status); renderTable(); });
$('recordSearch').addEventListener('input', () => { page = 0; renderTable(); });
$('prevPage').addEventListener('click', () => { page -= 1; renderTable(); });
$('nextPage').addEventListener('click', () => { page += 1; renderTable(); });
$('previewBtn').addEventListener('click', () => void runPreview());
$('selectPage').addEventListener('change', () => {
  for (const id of pageReadyIds) {
    if ($('selectPage').checked) selected.add(id);
    else selected.delete(id);
  }
  $('confirm').checked = false;
  renderTable();
});
$('confirm').addEventListener('change', updateActions);
$('syncSelectedBtn').addEventListener('click', () => void runSync());
void loadDirections();
void refreshStatus(false);
void refreshRecords();
void refreshWatchState();
void loadLlm();
