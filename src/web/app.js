const $ = (id) => document.getElementById(id);

const labels = {
  soda: '汽水音乐',
  netease: '网易云音乐',
  qq: 'QQ 音乐',
};

const stateText = {
  present: '已存在',
  done: '已同步过',
  ready: '可同步',
  pending: '待确认',
  suppressed: '保守跳过',
  uncertain: '存疑跳过',
  unmatched: '保守跳过',
  unresolved: '未搜索',
  blocked: '跨源拦截',
};

const stateChipClass = {
  present: 'chip-ok',
  done: 'chip-ok',
  ready: 'chip-ok',
  pending: 'chip-warn',
  suppressed: 'chip-skip',
  uncertain: 'chip-bad',
  unmatched: 'chip-skip',
  unresolved: 'chip-skip',
  blocked: 'chip-warn',
};

const libraryStatusLabel = {
  present: '在库',
  synced: '已同步',
  checking: '观察中',
  suppressed: '已抑制',
  pending: '待确认',
  uncertain: '存疑',
};

let toastTimer = null;
function showToast(message) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
  if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function artGradient(key) {
  const grads = [
    'linear-gradient(135deg,#f59e0b,#ec4899)',
    'linear-gradient(135deg,#6366f1,#3b82f6)',
    'linear-gradient(135deg,#10b981,#0ea5e9)',
    'linear-gradient(135deg,#ec4899,#8b5cf6)',
    'linear-gradient(135deg,#06b6d4,#2563eb)',
  ];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return grads[hash % grads.length];
}

function artInitials(title) {
  const trimmed = (title || '♪').trim();
  return trimmed.slice(0, 2).toUpperCase();
}

function formatDuration(ms) {
  if (!ms || ms <= 0) return '';
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = String(totalSec % 60).padStart(2, '0');
  return `${min}:${sec}`;
}

/* ── 主题切换（默认浅色，记入 localStorage） ── */
const THEME_KEY = 'musicpilot.theme';
function applyTheme(dark) {
  document.body.classList.toggle('dark', dark);
  $('themeBtn').textContent = dark ? '☀ 切浅色玻璃' : '◐ 切深色玻璃';
  try {
    localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light');
  } catch {
    // 忽略隐私模式存储限制
  }
}

function initTheme() {
  let saved = 'light';
  try {
    saved = localStorage.getItem(THEME_KEY) || 'light';
  } catch {
    saved = 'light';
  }
  applyTheme(saved === 'dark');
  $('themeBtn').addEventListener('click', () => {
    applyTheme(!document.body.classList.contains('dark'));
  });
}

/* ── 顶部胶囊导航切换 ── */
function initTabs() {
  const buttons = document.querySelectorAll('.lg-seg-btn');
  const views = document.querySelectorAll('.lg-view');
  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      for (const b of buttons) {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      }
      for (const v of views) v.classList.remove('active');
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      const target = document.getElementById(btn.dataset.view);
      if (target) target.classList.add('active');
    });
  }
}

/* ── 平台状态与统一喜欢库缓存 ── */
let cachedStatusRows = [];
let cachedWatchState = null;

function renderPlatformCards() {
  const byPlatform = cachedWatchState?.library?.byPlatform || {};
  const livenessMap = new Map((cachedWatchState?.sessions || []).map((s) => [s.platform, s]));
  const statusMap = new Map(cachedStatusRows.map((r) => [r.platform, r]));

  for (const platform of ['netease', 'qq', 'soda']) {
    const statusEl = $('cardStatus-' + platform);
    const metaEl = $('cardMeta-' + platform);
    const countEl = $('cardCount-' + platform);

    const status = statusMap.get(platform);
    const live = livenessMap.get(platform);
    const logged = status ? status.logged : live?.logged;
    const expired = live?.expired === true;

    statusEl.className = 'lg-pstatus';
    if (!logged) {
      statusEl.textContent = '● 未登录';
      statusEl.classList.add('bad');
      metaEl.textContent = '点击弹出扫码登录';
    } else if (expired) {
      statusEl.textContent = '● 已过期';
      statusEl.classList.add('warn');
      metaEl.textContent = '会话已过期，点击重扫';
    } else {
      statusEl.textContent = platform === 'soda' ? '● 只读源' : '● 在线';
      statusEl.classList.add('ok');
      const who = status?.nickname || status?.accountId || live?.accountId || '';
      metaEl.textContent = who ? `${who} · 点击管理` : (status?.note || '点击重扫或管理');
    }

    const count = byPlatform[platform];
    countEl.textContent = typeof count === 'number' ? String(count) : '—';
  }
}

async function refreshStatus(probe) {
  $('statusNote').textContent = probe ? '正在联网核对三平台账号…' : '读取本地会话状态…';
  $('statusNote').className = 'muted';
  try {
    const data = await api('/api/status' + (probe ? '?probe=1' : ''));
    cachedStatusRows = data.rows || [];
    renderPlatformCards();
    $('statusNote').textContent = probe ? '已完成联网核对。' : '当前为本地会话状态（点「联网核对账号」可在线验证）。';
    if (probe) showToast('已完成三平台账号联网核对');
  } catch (error) {
    $('statusNote').textContent = error.message;
    $('statusNote').className = 'bad';
  }
}

function renderUnifiedLibrary() {
  const list = $('libList');
  list.replaceChildren();
  if (!cachedWatchState) return;
  const lib = cachedWatchState.library;
  const allTracks = cachedWatchState.tracks || [];
  const query = ($('libSearch').value || '').trim().toLowerCase();

  $('libraryInfo').textContent =
    `曲目 ${lib.tracks} 首 · 多平台已铺开 ${lib.multiPlatform} 首 · 仅单平台 ${lib.singlePlatform} 首 · ` +
    `网易云 ${lib.byPlatform.netease} / QQ ${lib.byPlatform.qq} / 汽水 ${lib.byPlatform.soda}` +
    (lib.updatedAt ? ` · 最近更新 ${new Date(lib.updatedAt).toLocaleString()}` : '');

  const filtered = query
    ? allTracks.filter((t) => {
        const hay = [
          t.title,
          t.artist,
          t.album || '',
          ...Object.entries(t.platforms || {}).map(([p, r]) => `${labels[p] || p} ${p} ${r?.trackId || ''}`),
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(query);
      })
    : allTracks;

  if (filtered.length === 0) {
    list.appendChild(el('div', 'muted', allTracks.length === 0 ? '本地喜欢库尚无记录，执行预览或同步后会自动汇聚。' : '没有匹配检索条件的曲目。'));
    return;
  }

  for (const track of filtered.slice(0, 300)) {
    const row = el('div', 'lg-row');
    const art = el('div', 'lg-art', artInitials(track.title));
    art.style.background = artGradient(track.key || track.title);

    const info = el('div');
    info.appendChild(el('div', 'lg-t-title', `${track.title} · ${track.artist}`));
    const dur = formatDuration(track.ms);
    const subParts = [track.album || '未知专辑', dur].filter(Boolean);
    info.appendChild(el('div', 'lg-t-sub', subParts.join(' · ')));

    const badges = el('div', 'lg-btn-row');
    let count = 0;
    for (const p of ['netease', 'qq', 'soda']) {
      const rec = track.platforms?.[p];
      if (!rec) continue;
      count += 1;
      const chip = el('span', 'lg-chip ' + (rec.status === 'present' || rec.status === 'synced' ? 'chip-ok' : rec.status === 'uncertain' ? 'chip-bad' : 'chip-warn'));
      chip.textContent = `${labels[p].replace('音乐', '')} ${libraryStatusLabel[rec.status] || rec.status}`;
      chip.title = `ID: ${rec.trackId}`;
      badges.appendChild(chip);
    }

    const meta = el('div', 'lg-t-meta', count >= 2 ? `${count} 端已齐` : '单平台');
    row.append(art, info, badges, meta);
    list.appendChild(row);
  }

  if (filtered.length > 300) {
    list.appendChild(el('div', 'muted', `仅展示前 300 条，共匹配 ${filtered.length} 条；请输入更精确的关键词检索。`));
  }
}

async function refreshWatchState() {
  $('watchNote').textContent = '读取本地状态中…';
  $('watchNote').className = 'muted';
  try {
    const data = await api('/api/watch-state');
    cachedWatchState = data;
    const lib = data.library;

    $('statTracks').textContent = String(lib.tracks);
    $('statMulti').textContent = String(lib.multiPlatform);
    $('statSingle').textContent = String(lib.singlePlatform);
    $('statUpdated').textContent = lib.updatedAt ? new Date(lib.updatedAt).toLocaleString() : '尚未写入';

    const tbody = $('livenessTable').querySelector('tbody');
    tbody.replaceChildren();
    for (const row of data.sessions || []) {
      const tr = document.createElement('tr');
      tr.appendChild(el('td', '', row.label));

      const stateTd = document.createElement('td');
      const stateSpan = el(
        'span',
        !row.logged ? 'bad' : row.expired ? 'bad' : 'ok',
        !row.logged ? '未登录' : row.expired ? '已过期需重登' : '存活',
      );
      stateTd.appendChild(stateSpan);
      tr.appendChild(stateTd);

      tr.appendChild(el('td', 'mono', row.accountId || '—'));
      const at = row.lastRefreshedAt ?? row.lastVerifiedAt;
      tr.appendChild(el('td', 'mono', at ? new Date(at).toLocaleString() : '尚未保活'));
      tr.appendChild(el('td', 'muted', row.note || ''));
      tbody.appendChild(tr);
    }

    renderPlatformCards();
    renderUnifiedLibrary();
    $('watchNote').textContent = '已读取本地喜欢库与会话保活状态（纯本地只读）。';
  } catch (error) {
    $('watchNote').textContent = error.message;
    $('watchNote').className = 'bad';
  }
}

/* ── 扫码登录 & 汽水选单确认弹窗 ── */
let loginTimer = null;
let loginTicker = null;
let loginSession = null;

function setLoginButtons(disabled) {
  for (const btn of document.querySelectorAll('[data-login]')) btn.disabled = disabled;
  $('loginDiscard').hidden = !disabled;
}

function endLogin(message, bad) {
  clearTimeout(loginTimer);
  clearInterval(loginTicker);
  loginTimer = null;
  loginTicker = null;
  loginSession = null;
  setLoginButtons(false);
  $('loginState').textContent = '';
  if (message !== undefined) {
    $('loginMsg').textContent = message;
    $('loginMsg').className = bad ? 'bad' : 'muted';
  }
}

function renderLoginState() {
  if (!loginSession) return;
  const left = Math.max(0, Math.ceil((loginSession.expiresAt - Date.now()) / 1000));
  const cooling = Math.max(0, Math.ceil((loginSession.coolingUntil - Date.now()) / 1000));
  const parts = [`二维码有效期剩余 ${left} 秒`];
  if (cooling > 0) {
    parts.push(`上游限流冷却中，还需 ${cooling} 秒（冷却期内后端不向上游发请求）`);
  } else if (loginSession.nextPollAt) {
    const nextSec = Math.max(0, Math.ceil((loginSession.nextPollAt - Date.now()) / 1000));
    parts.push(`下次轮询 ${nextSec} 秒后（每 ${Math.round(loginSession.intervalMs / 1000)} 秒一轮）`);
  }
  parts.push(`状态：${loginSession.status}`);
  $('loginState').textContent = parts.join('；');
  if (left === 0) endLogin('二维码已过期，请重新生成', true);
}

function scheduleLoginPoll(delayMs) {
  clearTimeout(loginTimer);
  loginSession.nextPollAt = Date.now() + delayMs;
  loginTimer = setTimeout(pollLogin, delayMs);
}

async function pollLogin() {
  if (!loginSession) return;
  const id = loginSession.id;
  try {
    const poll = await api('/api/login/poll', { method: 'POST', body: JSON.stringify({ id }) });
    if (!loginSession || loginSession.id !== id) return;
    loginSession.status = poll.status;
    loginSession.coolingUntil = poll.cooling ? Date.now() + (poll.retryAfterMs || 0) : 0;
    $('loginMsg').textContent = poll.message;
    $('loginMsg').className = 'muted';
    if (poll.status === 'confirmed') {
      $('qrBox').hidden = true;
      endLogin(poll.message, false);
      showToast(poll.message);
      await Promise.all([refreshStatus(true), refreshWatchState()]);
      if ($('sodaBox').hidden === false) await sodaRefresh();
      return;
    }
    if (poll.status === 'expired' || poll.status === 'failed') {
      endLogin(poll.message, true);
      return;
    }
    const wait = Math.max(loginSession.intervalMs, poll.retryAfterMs || 0);
    scheduleLoginPoll(wait);
    renderLoginState();
  } catch (error) {
    endLogin(error.message, true);
  }
}

async function startLogin(platform) {
  if (loginSession) return;
  $('loginMsg').textContent = `正在生成${labels[platform]}二维码…`;
  $('loginMsg').className = 'muted';
  $('qrBox').hidden = true;
  $('qrText').textContent = '';
  try {
    const data = await api('/api/login/start', { method: 'POST', body: JSON.stringify({ platform }) });
    if (data.image) {
      $('qr').src = data.image;
      $('qrBox').hidden = false;
    }
    $('qrText').textContent = data.url ? `二维码地址：${data.url}` : '';
    $('loginMsg').textContent = `${data.message}（有效期至 ${new Date(data.expiresAt).toLocaleTimeString()}）`;
    loginSession = {
      id: data.id,
      platform,
      expiresAt: data.expiresAt,
      intervalMs: data.pollIntervalMs || 6000,
      coolingUntil: 0,
      nextPollAt: 0,
      status: 'waiting',
    };
    setLoginButtons(true);
    clearInterval(loginTicker);
    loginTicker = setInterval(renderLoginState, 1000);
    renderLoginState();
    scheduleLoginPoll(loginSession.intervalMs);
  } catch (error) {
    endLogin(error.message, true);
  }
}

async function sodaRefresh() {
  $('sodaInfo').textContent = '读取汽水状态中…';
  $('sodaInfo').className = 'muted';
  $('sodaTable').hidden = true;
  try {
    const data = await api('/api/soda/state');
    if (!data.logged) {
      $('sodaInfo').textContent = data.message || '汽水尚未登录';
      return;
    }
    const probe = data.probe;
    const info = $('sodaInfo');
    info.replaceChildren(
      document.createTextNode('账号 '),
      el('span', 'mono', data.account.id),
      document.createTextNode('；系统「我喜欢」判据：'),
      el('span', probe.ok ? 'ok' : 'bad', probe.ok ? '可用' : `不可用（${probe.reason}）`),
      document.createTextNode('；当前确认：'),
      data.selection
        ? el('span', 'ok', data.selection.label)
        : el('span', 'warn', '未确认（预览与同步都会零写入中止）'),
    );

    const tbody = $('sodaTable').querySelector('tbody');
    tbody.replaceChildren();
    for (const c of data.candidates || []) {
      const tr = document.createElement('tr');
      tr.appendChild(el('td', 'mono', c.id));
      tr.appendChild(el('td', '', c.name));
      tr.appendChild(el('td', '', c.trackCount ?? '未知'));

      const verdictTd = document.createElement('td');
      verdictTd.appendChild(
        el(
          'span',
          c.suspect ? 'bad' : 'ok',
          c.suspect ? `疑似自建：${(c.reasons || []).join('；')}（永不自动选中）` : '普通歌单',
        ),
      );
      tr.appendChild(verdictTd);

      const actionTd = document.createElement('td');
      const btn = el('button', 'lg-btn-soft', c.suspect ? '我已人工核对，确认选它' : '确认选它');
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        try {
          const res = await api('/api/soda/select', {
            method: 'POST',
            body: JSON.stringify({ kind: 'playlist', id: c.id, verified: c.suspect }),
          });
          showToast(res.message);
          await sodaRefresh();
        } catch (error) {
          $('sodaInfo').textContent = error.message;
          $('sodaInfo').className = 'bad';
        }
      });
      actionTd.appendChild(btn);
      tr.appendChild(actionTd);
      tbody.appendChild(tr);
    }
    $('sodaTable').hidden = false;
  } catch (error) {
    $('sodaInfo').textContent = error.message;
    $('sodaInfo').className = 'bad';
  }
}

function openQrModal(platform) {
  $('qrModalTitle').textContent = `${labels[platform]} · 扫码登录`;
  $('qrModalDesc').textContent = `请用手机 ${labels[platform]} App 扫描二维码确认授权，凭据仅保存于本机。`;
  $('sodaBox').hidden = platform !== 'soda';
  $('qrModalBackdrop').classList.add('open');
  if (platform === 'soda') void sodaRefresh();
  if (!loginSession) void startLogin(platform);
}

function closeQrModal() {
  $('qrModalBackdrop').classList.remove('open');
}

/* ── 大模型配置弹窗 ── */
let llmConfig;
let llmDefaults;
let llmPresets;
let editingId = '';
const llmInputs = {
  llmName: 'name',
  llmBase: 'baseUrl',
  llmModel: 'model',
  llmKey: 'apiKey',
  llmTimeout: 'timeoutMs',
  llmRetries: 'maxRetries',
};

function llmOptions(id, rows, placeholder, selected) {
  const select = $(id);
  select.replaceChildren(new Option(placeholder, ''));
  for (const row of rows) select.add(new Option(row.name || '未命名 Provider', row.id));
  select.value = selected || '';
}

function editingProvider() {
  return llmConfig?.providers.find((p) => p.id === editingId);
}

function updateLlmButtonBadge() {
  const active = llmConfig?.enabled && llmConfig?.activeId;
  $('openLlmBtn').textContent = active ? '✦ 大模型 · 已启用' : '✦ 大模型';
}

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
    ? `已保存 ${provider.keyMask}；留空保留。更换服务前请确认该密钥适用。`
    : '未保存密钥；本地服务不要求鉴权时可留空。';
  updateLlmButtonBadge();
}

function applyLlmView(data) {
  llmConfig = data.config;
  llmConfig.providers = data.config.providers.map((p) => ({ ...p, keyMask: p.apiKey, apiKey: '' }));
  llmDefaults = data.defaults;
  llmPresets = data.presets;
  if (!editingProvider()) editingId = llmConfig.activeId || llmConfig.providers[0]?.id || '';
  renderLlm();
}

function llmMessage(text, state) {
  $('llmFeedback').textContent = text;
  $('llmFeedback').className = 'lg-feedback ' + (state || '');
}

async function loadLlm() {
  try {
    applyLlmView(await api('/api/llm/config'));
    llmMessage('');
    $('llmControls').disabled = false;
  } catch (error) {
    llmMessage(error.message, 'bad');
  }
}

function providerPayload({ keyMask, hasKey, ...provider }) {
  return provider;
}

async function submitLlm(test) {
  $('llmControls').disabled = true;
  llmMessage(test ? '正在连接所选模型…' : '正在保存…');
  try {
    const body = test
      ? { provider: providerPayload(editingProvider()) }
      : { ...llmConfig, providers: llmConfig.providers.map(providerPayload) };
    const data = await api('/api/llm/' + (test ? 'test' : 'config'), {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (!test) applyLlmView(data);
    llmMessage(test ? data.message : '已保存。下一次预览或同步使用最新配置。', 'ok');
  } catch (error) {
    llmMessage(error.message, 'bad');
  } finally {
    $('llmControls').disabled = false;
  }
}

function initLlmModal() {
  $('openLlmBtn').addEventListener('click', () => $('llmModalBackdrop').classList.add('open'));
  $('llmModalClose').addEventListener('click', () => $('llmModalBackdrop').classList.remove('open'));
  $('llmModalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('llmModalBackdrop')) $('llmModalBackdrop').classList.remove('open');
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

  $('llmEnabled').addEventListener('change', () => {
    llmConfig.enabled = $('llmEnabled').checked;
  });
  $('llmActive').addEventListener('change', () => {
    llmConfig.activeId = $('llmActive').value || null;
  });
  $('llmEditing').addEventListener('change', () => {
    editingId = $('llmEditing').value;
    renderLlm();
  });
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
    llmConfig.providers.push({
      id: editingId,
      name: '新 Provider',
      protocol: 'openai-compatible',
      baseUrl: '',
      apiKey: '',
      model: '',
      ...llmDefaults,
    });
    if (llmConfig.providers.length === 1) llmConfig.activeId = editingId;
    renderLlm();
    $('llmPreset').focus();
    llmMessage('新增项尚未保存。');
  });
  $('llmDelete').addEventListener('click', () => {
    const removingActive = llmConfig.activeId === editingId;
    llmConfig.providers = llmConfig.providers.filter((p) => p.id !== editingId);
    if (removingActive) {
      llmConfig.activeId = null;
      llmConfig.enabled = false;
    }
    editingId = llmConfig.providers[0]?.id || '';
    renderLlm();
    llmMessage(removingActive ? '已移除生效项并关闭启用开关，保存后生效。' : '已移除所选项，保存后生效。');
  });
  $('llmForm').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitLlm(false);
  });
  $('llmTest').addEventListener('click', () => {
    if ($('llmBase').reportValidity()) void submitLlm(true);
  });
}

/* ── 同步工作台（六向预览 + 单曲勾选 + 整向同步） ── */
let selectedTrackIds = new Set();
let lastPreviewSingle = null;
let previewSeq = 0;

function updateSelectedSyncButton() {
  const count = selectedTrackIds.size;
  const btn = $('syncSelectedBtn');
  const directionMatches =
    Boolean(lastPreviewSingle) &&
    lastPreviewSingle.from === $('from').value &&
    lastPreviewSingle.to === $('to').value;
  btn.textContent = `同步勾选曲目 (${count})`;
  btn.disabled = count === 0 || !$('confirm').checked || !directionMatches;
}

function invalidatePreview() {
  previewSeq += 1;
  selectedTrackIds.clear();
  lastPreviewSingle = null;
  $('plans').replaceChildren();
  $('selectReadyBtn').hidden = true;
  $('clearSelectBtn').hidden = true;
  updateSelectedSyncButton();
}

function itemBadge(item) {
  if (item.state === 'ready' && typeof item.reason === 'string' && item.reason.includes('LLM')) {
    return { text: 'LLM 优选', cls: 'chip-ai' };
  }
  return {
    text: stateText[item.state] || item.state,
    cls: stateChipClass[item.state] || 'chip-skip',
  };
}

function renderPlan(plan, selectable) {
  const wrap = el('div', 'lg-plan-block');
  const head = el('div', 'lg-plan-head');
  head.appendChild(el('h3', 'lg-plan-title', `${labels[plan.from]} → ${labels[plan.to]}`));

  const counts = Object.entries(plan.counts || {})
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${stateText[k] || k} ${n}`)
    .join(' · ');
  head.appendChild(
    el(
      'div',
      'muted',
      `源 ${plan.sourceSelection} · 目标 ${plan.targetSelection} · 共 ${plan.items.length} 首${counts ? ' · ' + counts : ''}`,
    ),
  );
  wrap.appendChild(head);

  const list = el('div', 'lg-list');
  for (const item of plan.items) {
    const canSelect = selectable && item.state === 'ready';
    const row = el('div', canSelect ? 'lg-row has-check' : 'lg-row');

    if (canSelect) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selectedTrackIds.has(item.source.id);
      cb.dataset.trackId = item.source.id;
      cb.ariaLabel = `选择 ${item.source.title}`;
      cb.addEventListener('change', () => {
        if (cb.checked) selectedTrackIds.add(item.source.id);
        else selectedTrackIds.delete(item.source.id);
        updateSelectedSyncButton();
      });
      row.appendChild(cb);
    }

    const art = el('div', 'lg-art', artInitials(item.source.title));
    art.style.background = artGradient(item.source.id || item.source.title);

    const info = el('div');
    info.appendChild(el('div', 'lg-t-title', `${item.source.title} · ${item.source.artist}`));
    const targetText = item.target
      ? `匹配候选：${item.target.title} · ${item.target.artist}（${item.reason}）`
      : item.reason;
    info.appendChild(el('div', 'lg-t-sub', targetText));

    const badge = itemBadge(item);
    const chip = el('span', 'lg-chip ' + badge.cls, badge.text);
    const meta = el('div', 'lg-t-meta', item.state === 'ready' ? '可写入' : '只读');

    row.append(art, info, chip, meta);
    list.appendChild(row);
  }
  wrap.appendChild(list);
  return wrap;
}

async function runPreview(all) {
  invalidatePreview();
  const seq = previewSeq;
  const reqFrom = $('from').value;
  const reqTo = $('to').value;
  $('previewNote').textContent = '只读预览中（不写任何平台）…';
  $('previewNote').className = 'muted';

  try {
    const body = all
      ? { resolve: $('resolve').checked }
      : { from: reqFrom, to: reqTo, resolve: $('resolve').checked };
    const data = await api(all ? '/api/preview-all' : '/api/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (seq !== previewSeq) return;
    if (!all && ($('from').value !== reqFrom || $('to').value !== reqTo)) return;
    const plans = all ? data.plans : [data.plan];
    if (!all && plans[0]) {
      lastPreviewSingle = plans[0];
      const readyIds = plans[0].items.filter((i) => i.state === 'ready').map((i) => i.source.id);
      if (readyIds.length > 0) {
        $('selectReadyBtn').hidden = false;
        $('clearSelectBtn').hidden = false;
      }
    }
    for (const plan of plans) $('plans').appendChild(renderPlan(plan, !all));
    $('previewNote').textContent = `完成：${plans.length} 个方向，全部只读，未发出任何写入请求。`;
    updateSelectedSyncButton();
  } catch (error) {
    if (seq !== previewSeq) return;
    $('previewNote').textContent = error.message;
    $('previewNote').className = 'bad';
  }
}

async function runSync(onlyIds) {
  if (!$('confirm').checked) {
    $('syncNote').textContent = '请先勾选二次确认框。';
    $('syncNote').className = 'bad';
    return;
  }
  const currentFrom = $('from').value;
  const currentTo = $('to').value;
  if (onlyIds) {
    if (!lastPreviewSingle || lastPreviewSingle.from !== currentFrom || lastPreviewSingle.to !== currentTo) {
      $('syncNote').textContent = '当前方向与最近一次有效预览不一致，请重新预览差异后再同步。';
      $('syncNote').className = 'bad';
      return;
    }
  }
  const from = onlyIds ? lastPreviewSingle.from : currentFrom;
  const to = onlyIds ? lastPreviewSingle.to : currentTo;

  $('syncNote').textContent = onlyIds ? `正在同步勾选的 ${onlyIds.length} 首曲目…` : '正在执行整向同步…';
  $('syncNote').className = 'muted';
  $('syncOut').hidden = true;
  try {
    const payload = {
      from,
      to,
      confirm: true,
      ...(onlyIds ? { only: onlyIds } : {}),
    };
    const data = await api('/api/sync', { method: 'POST', body: JSON.stringify(payload) });
    const r = data.report;
    const summary =
      (r.aborted ? `已中止：${r.abortReason}` : '同步完成') +
      `；新增 ${r.written.length}，回读确认 ${r.confirmedByReadback.length}，抑制 ${r.suppressed.length}，待确认 ${r.pending.length}，跳过 ${r.skipped.length}。`;
    $('syncNote').textContent = summary;
    $('syncNote').className = r.aborted ? 'bad' : 'ok';
    $('syncOut').textContent = JSON.stringify(r, null, 2);
    $('syncOut').hidden = false;
    showToast(r.aborted ? '同步已中止' : `同步完成：新增 ${r.written.length} 首`);
    await refreshWatchState();
  } catch (error) {
    $('syncNote').textContent = error.message;
    $('syncNote').className = 'bad';
  }
}

function fillSelects() {
  for (const id of ['from', 'to']) {
    const select = $(id);
    select.replaceChildren();
    for (const [key, label] of Object.entries(labels)) {
      select.add(new Option(label, key));
    }
  }
  $('from').value = 'soda';
  $('to').value = 'netease';
}

/* ── 初始化绑定 ── */
initTheme();
initTabs();
fillSelects();
initLlmModal();

for (const card of document.querySelectorAll('[data-platform-card]')) {
  card.addEventListener('click', () => openQrModal(card.dataset.platformCard));
}
for (const btn of document.querySelectorAll('[data-login]')) {
  btn.addEventListener('click', () => void startLogin(btn.dataset.login));
}
$('qrModalClose').addEventListener('click', closeQrModal);
$('qrModalBackdrop').addEventListener('click', (e) => {
  if (e.target === $('qrModalBackdrop')) closeQrModal();
});
$('loginDiscard').addEventListener('click', () => {
  $('qrBox').hidden = true;
  endLogin('已作废当前二维码，可重新选择平台生成。', false);
});
$('sodaRefresh').addEventListener('click', () => void sodaRefresh());

$('refresh').addEventListener('click', () => void refreshStatus(true));
$('watchRefresh').addEventListener('click', () => void refreshWatchState());
$('libRefreshBtn').addEventListener('click', () => void refreshWatchState());
$('libSearch').addEventListener('input', renderUnifiedLibrary);

$('from').addEventListener('change', () => {
  invalidatePreview();
  $('confirm').checked = false;
  $('previewNote').textContent = '方向已切换，请重新预览差异。';
  $('previewNote').className = 'muted';
});
$('to').addEventListener('change', () => {
  invalidatePreview();
  $('confirm').checked = false;
  $('previewNote').textContent = '方向已切换，请重新预览差异。';
  $('previewNote').className = 'muted';
});
$('previewOne').addEventListener('click', () => void runPreview(false));
$('previewAll').addEventListener('click', () => void runPreview(true));
$('confirm').addEventListener('change', updateSelectedSyncButton);
$('selectReadyBtn').addEventListener('click', () => {
  if (!lastPreviewSingle) return;
  for (const item of lastPreviewSingle.items) {
    if (item.state === 'ready') selectedTrackIds.add(item.source.id);
  }
  for (const cb of document.querySelectorAll('#plans input[type="checkbox"][data-track-id]')) {
    cb.checked = selectedTrackIds.has(cb.dataset.trackId);
  }
  updateSelectedSyncButton();
});
$('clearSelectBtn').addEventListener('click', () => {
  selectedTrackIds.clear();
  for (const cb of document.querySelectorAll('#plans input[type="checkbox"][data-track-id]')) {
    cb.checked = false;
  }
  updateSelectedSyncButton();
});
$('syncSelectedBtn').addEventListener('click', () => {
  if (selectedTrackIds.size > 0) void runSync([...selectedTrackIds]);
});
$('sync').addEventListener('click', () => void runSync(null));

void refreshStatus(false);
void refreshWatchState();
void loadLlm();
