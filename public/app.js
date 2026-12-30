let accounts = [];
let accountDetails = {};
let mfaPending = null;
let confirmResolver = null;
let globalRunning = false;
const runningAccountIds = new Set();
let webAuthRequired = true;
let currentUser = null;
let isBootstrapping = true;
let sseConnection = null;
let lastLiveSnapshot = null;
let nonecapState = { envKey: false, activeCount: 0, keys: [] };

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function syncRunControls() {
  document.getElementById('live-text').textContent = globalRunning ? 'RUNNING' : 'ONLINE';
  const btnRunAll = document.getElementById('btn-run-all');
  if (btnRunAll) {
    btnRunAll.disabled = globalRunning;
    btnRunAll.textContent = globalRunning ? '● Đang chạy...' : '▶ Chạy tất cả';
  }
}

function clearRunningQuestStates() {
  runningAccountIds.clear();
  for (const detail of Object.values(accountDetails)) {
    const list = [...(detail?.quests || []), ...(detail?.claimableQuests || [])];
    for (const q of list) {
      if (q.uiState === 'working' || q.uiState === 'claiming') {
        delete q.uiState;
      }
    }
  }
}

function notify(msg, type = 'info', title = null, duration = 4200) {
  const stack = document.getElementById('notify-stack');
  const map = {
    success: { icon: '✓', defaultTitle: 'Thành công' },
    error: { icon: '✕', defaultTitle: 'Lỗi' },
    warn: { icon: '!', defaultTitle: 'Cảnh báo' },
    info: { icon: 'i', defaultTitle: 'Thông báo' },
  };
  const cfg = map[type] || map.info;
  const el = document.createElement('div');
  el.className = `notify-item notify-${type}`;
  el.style.setProperty('--dur', `${duration}ms`);
  el.innerHTML = `
    <div class="notify-icon">${cfg.icon}</div>
    <div class="notify-body">
      <div class="notify-title">${escapeHtml(title || cfg.defaultTitle)}</div>
      <div class="notify-msg">${escapeHtml(msg)}</div>
    </div>
    <button class="notify-close" aria-label="Đóng">×</button>
    <div class="notify-timer"></div>
  `;
  const dismiss = () => {
    if (el.classList.contains('leaving')) return;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  };
  el.addEventListener('click', dismiss);
  stack.appendChild(el);
  if (stack.children.length > 5) stack.firstElementChild.remove();
  setTimeout(dismiss, duration);
}

function customConfirm({ title = 'Xác nhận thao tác', message = '', confirmText = 'Xác nhận' }) {
  return new Promise((resolve) => {
    confirmResolver = resolve;
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-msg').textContent = message;
    document.getElementById('confirm-ok-btn').textContent = confirmText;
    openModal('modal-confirm');
  });
}

function resolveConfirm(val) {
  closeModal('modal-confirm');
  if (confirmResolver) {
    const fn = confirmResolver;
    confirmResolver = null;
    fn(Boolean(val));
  }
}

function appendLog(msg, type = 'info', ts = new Date().toLocaleTimeString()) {
  const box = document.getElementById('log-box');
  const ph = box.querySelector('.log-placeholder');
  if (ph) ph.remove();
  const div = document.createElement('div');
  div.className = `log-${type}`;
  div.textContent = `[${ts}] ${msg}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function openModal(id) {
  document.getElementById(id)?.classList.add('open');
}

function closeModal(id) {
  document.getElementById(id)?.classList.remove('open');
}

function closeLoginModal() {
  mfaPending = null;
  document.getElementById('mfa-section').style.display = 'none';
  document.getElementById('mfa-methods-info').textContent = '';
  document.getElementById('btn-send-sms').style.display = 'none';
  document.getElementById('btn-login-submit').textContent = 'Đăng nhập';
  document.getElementById('login-email').value = '';
  document.getElementById('login-pass').value = '';
  document.getElementById('login-label').value = '';
  document.getElementById('mfa-code').value = '';
  closeModal('modal-login');
}

function toggleSmsSendBtn() {
  const mfaType = document.getElementById('mfa-type').value;
  document.getElementById('btn-send-sms').style.display = mfaType === 'sms' ? 'inline-flex' : 'none';
}

async function sendMfaSms() {
  if (!mfaPending?.ticket) return notify('Chưa có phiên 2FA, vui lòng đăng nhập lại', 'warn');
  if (mfaPending.sms === false) {
    return notify('Tài khoản này chưa bật SMS Backup 2FA trên Discord (sms=false) — hãy dùng Authenticator (TOTP) hoặc Backup Code.', 'warn', 'SMS không khả dụng', 5500);
  }
  const btn = document.getElementById('btn-send-sms');
  btn.disabled = true;
  try {
    const res = await api('/api/auth/mfa/sms/send', {
      method: 'POST',
      body: JSON.stringify({ ticket: mfaPending.ticket }),
    });
    notify(res.phone ? `Đã gửi mã SMS tới ${res.phone}` : 'Discord đã gửi mã SMS về điện thoại', 'success');
  } catch (err) {
    notify(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function maskProxy(p) {
  if (!p) return null;
  return p.replace(/:([^:@/]+)@/, ':***@');
}

function updateProxyBadge(proxy) {
  const badge = document.getElementById('proxy-badge');
  if (proxy) {
    badge.textContent = 'ACTIVE: ' + maskProxy(proxy);
    badge.className = 'badge badge-green';
  } else {
    badge.textContent = 'Chưa gắn proxy (Direct IP)';
    badge.className = 'badge badge-amber';
  }
}

function switchTab(tab) {
  const isAdmin = currentUser?.role === 'admin';
  const activeTab = isAdmin && (tab === 'admin' || tab === 'keys') ? tab : 'quests';
  const qEl = document.getElementById('tab-quests');
  const aEl = document.getElementById('tab-admin');
  const kEl = document.getElementById('tab-keys');
  if (qEl) qEl.style.display = activeTab === 'quests' ? 'block' : 'none';
  if (aEl) aEl.style.display = activeTab === 'admin' ? 'block' : 'none';
  if (kEl) kEl.style.display = activeTab === 'keys' ? 'block' : 'none';
  document.querySelectorAll('#admin-nav-tabs .nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });
  if (activeTab === 'admin') loadAdminUsers();
  else if (activeTab === 'keys') loadKeyPool();
}

function applyCurrentUser(u) {
  currentUser = u || null;
  const chip = document.getElementById('stat-user-chip');
  const label = document.getElementById('stat-user');
  const navTabs = document.getElementById('admin-nav-tabs');
  const logoutBtn = document.getElementById('btn-logout');
  if (currentUser) {
    if (chip) chip.style.display = 'inline-flex';
    if (label) label.textContent = currentUser.role === 'admin' ? `${currentUser.username} (ADMIN)` : currentUser.username;
    if (logoutBtn) logoutBtn.style.display = 'inline-flex';
    if (navTabs) navTabs.style.display = currentUser.role === 'admin' ? 'flex' : 'none';
    if (currentUser.role !== 'admin') switchTab('quests');
  } else {
    if (chip) chip.style.display = 'none';
    if (logoutBtn) logoutBtn.style.display = 'none';
    if (navTabs) navTabs.style.display = 'none';
    switchTab('quests');
  }
}

function showAuthScreen(errMsg = '') {
  document.body.classList.remove('auth-checking');
  document.body.classList.add('auth-locked');
  const errEl = document.getElementById('web-auth-err');
  if (errEl) errEl.textContent = errMsg;
  const input = document.getElementById('web-auth-user');
  if (input) setTimeout(() => input.focus(), 60);
}

function hideAuthScreen() {
  document.body.classList.remove('auth-checking');
  document.body.classList.remove('auth-locked');
  const errEl = document.getElementById('web-auth-err');
  if (errEl) errEl.textContent = '';
}

function toggleWebAuthPass() {
  const input = document.getElementById('web-auth-pass');
  if (!input) return;
  input.type = input.type === 'password' ? 'text' : 'password';
}

async function submitWebAuthLogin(e) {
  e.preventDefault();
  const userInput = document.getElementById('web-auth-user');
  const passInput = document.getElementById('web-auth-pass');
  const errEl = document.getElementById('web-auth-err');
  const btn = document.getElementById('btn-web-auth-submit');
  const username = (userInput?.value || '').trim();
  const password = passInput?.value || '';
  if (!username || !password) return;
  errEl.textContent = '';
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Đang xác thực...';
  try {
    const res = await fetch('/api/web-auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      errEl.textContent = data.error || 'Sai tên đăng nhập hoặc mật khẩu';
      passInput.select();
      return;
    }
    passInput.value = '';
    applyCurrentUser(data.user);
    hideAuthScreen();
    await bootstrapDashboard();
  } catch (err) {
    errEl.textContent = err?.message || 'Không thể kết nối server';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Đăng nhập bảng điều khiển';
  }
}

async function logoutWebAuth() {
  try {
    await fetch('/api/web-auth/logout', { method: 'POST' });
  } catch {}
  if (sseConnection) {
    try { sseConnection.close(); } catch {}
    sseConnection = null;
  }
  accounts = [];
  accountDetails = {};
  lastLiveSnapshot = null;
  globalRunning = false;
  runningAccountIds.clear();
  applyCurrentUser(null);
  const proxyInput = document.getElementById('proxy-input');
  if (proxyInput) proxyInput.value = '';
  const logBox = document.getElementById('log-box');
  if (logBox) logBox.innerHTML = '';
  renderAccounts();
  showAuthScreen('');
}

let adminUsersCache = [];
let keyPoolItems = [];

async function loadAdminUsers() {
  if (currentUser?.role !== 'admin') return;
  try {
    const res = await api('/api/admin/users');
    adminUsersCache = res.users || [];
    renderAdminUsers(adminUsersCache);
    populateBulkAssignUserSelect();
  } catch (err) {
    notify(err.message, 'error', 'Admin');
  }
}

function populateBulkAssignUserSelect() {
  const sel = document.getElementById('kp-bulk-user');
  if (!sel) return;
  const targetUsers = adminUsersCache.filter((u) => u.isActive && u.role !== 'admin');
  if (!targetUsers.length) {
    sel.innerHTML = '<option value="">Chưa có user thường nào</option>';
    return;
  }
  const prev = sel.value;
  sel.innerHTML = targetUsers
    .map((u) => `<option value="${u.id}">Cấp cho: ${escapeHtml(u.username)} (#${u.id})</option>`)
    .join('');
  if (prev && targetUsers.some((u) => String(u.id) === prev)) sel.value = prev;
}

async function loadKeyPool() {
  if (currentUser?.role !== 'admin') return;
  try {
    if (!adminUsersCache.length) await loadAdminUsers();
    const res = await api('/api/admin/key-pool');
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

function renderKeyPool(summary, keys) {
  const s = summary || { total: keys.length, freeActive: 0, assigned: 0, dead: 0 };
  const setTxt = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(v ?? 0);
  };
  setTxt('kp-total', s.total);
  setTxt('kp-free', s.freeActive);
  setTxt('kp-assigned', s.assigned);
  setTxt('kp-dead', s.dead);

  const tbody = document.getElementById('key-pool-tbody');
  if (!tbody) return;
  if (!keys.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">Kho key đang trống. Chạy auto-register hoặc dán key vào ô trên.</td></tr>';
    return;
  }
  const targetUsers = adminUsersCache.filter((u) => u.isActive && u.role !== 'admin');
  tbody.innerHTML = keys
    .map((k) => {
      const statusBadge =
        k.status === 'active'
          ? '<span class="badge badge-green">● ACTIVE</span>'
          : k.status === 'exhausted'
          ? '<span class="badge badge-amber">⚠ HẾT QUOTA</span>'
          : '<span class="badge badge-red">✖ LỖI</span>';
      const creditsText =
        k.creditsBalance !== null && k.creditsBalance !== undefined ? Number(k.creditsBalance).toLocaleString() : '—';
      const assignedHtml = k.assignedUserId
        ? `<span class="badge badge-cyan">${escapeHtml(k.assignedUsername || `User #${k.assignedUserId}`)}</span>`
        : '<span class="muted">Trong kho</span>';
      const userOpts = targetUsers
        .map(
          (u) =>
            `<option value="${u.id}" ${u.id === k.assignedUserId ? 'selected' : ''}>${escapeHtml(u.username)}</option>`
        )
        .join('');
      const assignControl =
        k.status === 'active' && targetUsers.length
          ? `<select class="kp-assign-select" data-key-id="${k.id}" style="width:auto; min-width:110px; padding:4px 8px; font-size:12px;">
               <option value="">-- Chọn user --</option>
               ${userOpts}
             </select>
             <button class="btn btn-sm btn-green" data-action="assign-key-pool" data-key-id="${k.id}">Cấp</button>`
          : '';
      const revokeBtn = k.assignedUserId
        ? `<button class="btn btn-sm btn-amber" data-action="revoke-key-pool" data-key-id="${k.id}">Thu hồi</button>`
        : '';
      return `<tr>
        <td style="font-family:'Share Tech Mono',monospace;">#${k.id}</td>
        <td><code>${escapeHtml(k.maskedKey)}</code></td>
        <td style="font-size:12px;">${escapeHtml(k.email || '—')}</td>
        <td>${statusBadge}</td>
        <td style="font-family:'Share Tech Mono',monospace;">${creditsText}</td>
        <td>${assignedHtml}</td>
        <td>
          <div class="row" style="gap:6px; flex-wrap:nowrap;">
            ${assignControl}
            ${revokeBtn}
            <button class="btn btn-sm btn-red" data-action="delete-key-pool" data-key-id="${k.id}">Xóa</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');
}

async function importKeyPool() {
  const input = document.getElementById('kp-import-input');
  const raw = (input?.value || '').trim();
  if (!raw) return notify('Dán ít nhất 1 NoneCap key vào ô nhập', 'warn');
  try {
    notify('Đang xác minh & nhập key vào kho...', 'info');
    const res = await api('/api/admin/key-pool/import', { method: 'POST', body: JSON.stringify({ keys: raw }) });
    input.value = '';
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
    notify(`Đã nhập ${res.importedCount || 0} key vào kho`, 'success', 'Kho Key');
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

async function checkAllKeyPool() {
  try {
    notify('Đang kiểm tra số dư toàn bộ kho key...', 'info');
    const res = await api('/api/admin/key-pool/check-all', { method: 'POST', body: JSON.stringify({}) });
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
    notify('Đã cập nhật trạng thái toàn bộ kho key', 'success', 'Kho Key');
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

async function assignBulkKeyPool(e) {
  e.preventDefault();
  const userId = Number(document.getElementById('kp-bulk-user')?.value);
  const count = Number(document.getElementById('kp-bulk-count')?.value);
  if (!userId || !count) return notify('Chọn user và nhập số lượng key', 'warn');
  try {
    const res = await api('/api/admin/key-pool/assign-bulk', {
      method: 'POST',
      body: JSON.stringify({ userId, count }),
    });
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
    notify(`Đã cấp ${res.assignedCount} key từ kho`, 'success', 'Kho Key');
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

async function assignSingleKeyPool(keyId) {
  const sel = document.querySelector(`.kp-assign-select[data-key-id="${keyId}"]`);
  const userId = Number(sel?.value);
  if (!userId) return notify('Chọn user muốn cấp key', 'warn');
  try {
    const res = await api('/api/admin/key-pool/assign', { method: 'POST', body: JSON.stringify({ keyId, userId }) });
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
    notify('Đã cấp key cho user', 'success', 'Kho Key');
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

async function revokeKeyPool(keyId) {
  try {
    const res = await api('/api/admin/key-pool/revoke', { method: 'POST', body: JSON.stringify({ keyId }) });
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
    notify('Đã thu hồi key về kho', 'info', 'Kho Key');
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

async function deleteKeyPool(keyId) {
  try {
    const res = await api('/api/admin/key-pool/delete', { method: 'POST', body: JSON.stringify({ keyId }) });
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
    notify('Đã xóa key khỏi kho', 'info', 'Kho Key');
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

async function purgeDeadKeyPool() {
  const ok = await customConfirm({
    title: 'Dọn kho key',
    message: 'Xóa toàn bộ key hết quota / lỗi khỏi kho (và rút khỏi danh sách user đang giữ)?',
    confirmText: 'Xóa key chết',
  });
  if (!ok) return;
  try {
    const res = await api('/api/admin/key-pool/purge-dead', { method: 'POST', body: JSON.stringify({}) });
    keyPoolItems = res.keys || [];
    renderKeyPool(res.summary, keyPoolItems);
    notify(`Đã dọn ${res.purgedCount || 0} key hết quota/lỗi`, 'info', 'Kho Key');
  } catch (err) {
    notify(err.message, 'error', 'Kho Key');
  }
}

function renderAdminUsers(users) {
  const tbody = document.getElementById('admin-users-tbody');
  if (!tbody) return;
  if (!users.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">Chưa có tài khoản nào.</td></tr>';
    return;
  }
  tbody.innerHTML = users.map((u) => {
    const isSelf = currentUser && u.id === currentUser.id;
    const roleBadge = u.role === 'admin' ? '<span class="badge badge-cyan">ADMIN</span>' : '<span class="badge">USER</span>';
    const statusBadge = u.isActive ? '<span class="badge badge-green">● ACTIVE</span>' : '<span class="badge badge-red">✖ KHÓA</span>';
    return `<tr>
      <td style="font-family:'Share Tech Mono',monospace;">#${u.id}</td>
      <td><strong>${escapeHtml(u.username)}</strong>${isSelf ? ' <span class="muted">(bạn)</span>' : ''}</td>
      <td>${roleBadge}</td>
      <td>${statusBadge}</td>
      <td style="font-family:'Share Tech Mono',monospace;">${u.accountCount || 0}</td>
      <td>
        <div class="row" style="gap:6px;">
          <button class="btn btn-sm btn-cyan" data-action="admin-reset-pass" data-user-id="${u.id}" data-username="${escapeHtml(u.username)}">Đổi MK</button>
          ${!isSelf ? `<button class="btn btn-sm ${u.isActive ? 'btn-amber' : 'btn-green'}" data-action="admin-toggle-user" data-user-id="${u.id}" data-next-active="${u.isActive ? '0' : '1'}">${u.isActive ? 'Khóa' : 'Mở khóa'}</button>` : ''}
          ${!isSelf ? `<button class="btn btn-sm btn-red" data-action="admin-delete-user" data-user-id="${u.id}" data-username="${escapeHtml(u.username)}">Xóa</button>` : ''}
        </div>
      </td>
    </tr>`;
  }).join('');
}

async function createAdminUser(e) {
  e.preventDefault();
  const uEl = document.getElementById('new-user-name');
  const pEl = document.getElementById('new-user-pass');
  const rEl = document.getElementById('new-user-role');
  try {
    const res = await api('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify({ username: uEl.value.trim(), password: pEl.value, role: rEl.value }),
    });
    uEl.value = '';
    pEl.value = '';
    renderAdminUsers(res.users || []);
    notify(`Đã tạo tài khoản ${res.user?.username || ''}`, 'success', 'Admin');
  } catch (err) {
    notify(err.message, 'error', 'Admin');
  }
}

async function toggleAdminUser(id, isActive) {
  try {
    const res = await api('/api/admin/users/toggle', { method: 'POST', body: JSON.stringify({ id, isActive }) });
    renderAdminUsers(res.users || []);
    notify(isActive ? 'Đã mở khóa tài khoản' : 'Đã khóa tài khoản & thu hồi toàn bộ phiên', 'info', 'Admin');
  } catch (err) {
    notify(err.message, 'error', 'Admin');
  }
}

async function resetAdminUserPass(id, username) {
  const newPass = window.prompt(`Nhập mật khẩu mới cho "${username}" (>= 6 ký tự):`);
  if (!newPass) return;
  try {
    await api('/api/admin/users/reset-password', { method: 'POST', body: JSON.stringify({ id, password: newPass }) });
    notify(`Đã đổi mật khẩu & đăng xuất các phiên cũ của ${username}`, 'success', 'Admin');
  } catch (err) {
    notify(err.message, 'error', 'Admin');
  }
}

async function deleteAdminUser(id, username) {
  const ok = await customConfirm({
    title: 'Xóa tài khoản web',
    message: `Xóa user "${username}" cùng toàn bộ token Discord, proxy và NoneCap key của họ?`,
    confirmText: 'Xóa vĩnh viễn',
  });
  if (!ok) return;
  try {
    const res = await api('/api/admin/users/delete', { method: 'POST', body: JSON.stringify({ id }) });
    renderAdminUsers(res.users || []);
    notify(`Đã xóa user ${username}`, 'info', 'Admin');
  } catch (err) {
    notify(err.message, 'error', 'Admin');
  }
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.authRequired) {
    showAuthScreen('Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại');
    throw new Error(data.error || 'Chưa đăng nhập');
  }
  if (!res.ok) throw new Error(data.error || `Server trả lỗi HTTP ${res.status}`);
  return data;
}

function applyLiveSnapshot(snap, hydrateLogs = false) {
  if (!snap || typeof snap !== 'object') return;
  lastLiveSnapshot = snap;
  globalRunning = Boolean(snap.isRunning);
  runningAccountIds.clear();
  if (Array.isArray(snap.runningAccountIds)) {
    for (const id of snap.runningAccountIds) runningAccountIds.add(Number(id));
  }
  const byAcc = snap.questStates || {};
  for (const [accIdStr, qMap] of Object.entries(byAcc)) {
    const detail = accountDetails[Number(accIdStr)];
    if (!detail || !qMap) continue;
    const list = [...(detail.quests || []), ...(detail.claimableQuests || [])];
    for (const [questId, st] of Object.entries(qMap)) {
      const q = list.find((item) => item.id === questId);
      if (!q || !st) continue;
      if (typeof st.progress === 'number') q.progress = Math.max(q.progress || 0, st.progress);
      if (typeof st.target === 'number' && st.target > 0) q.target = st.target;
      if (q.target > 0 && q.progress >= q.target) q.isCompleted = true;
      if (st.state) {
        q.uiState = st.state;
        if (st.state === 'claimed') {
          q.isClaimed = true;
          q.isCompleted = true;
        }
      }
    }
  }
  if (hydrateLogs && Array.isArray(snap.recentLogs) && snap.recentLogs.length > 0) {
    const logBox = document.getElementById('log-box');
    if (logBox && (logBox.childElementCount === 0 || logBox.querySelector('.log-placeholder'))) {
      logBox.innerHTML = '';
      for (const entry of snap.recentLogs) {
        appendLog(entry.message, entry.type, entry.timestamp);
      }
    }
  }
  syncRunControls();
  renderAccounts();
}

async function init() {
  try {
    const authRes = await fetch('/api/web-auth/status');
    const auth = await authRes.json().catch(() => ({ authRequired: true, authenticated: false }));
    webAuthRequired = Boolean(auth.authRequired);
    if (webAuthRequired && !auth.authenticated) {
      applyCurrentUser(null);
      showAuthScreen('');
      return;
    }
    applyCurrentUser(auth.user);
    hideAuthScreen();
    await bootstrapDashboard();
  } catch (err) {
    appendLog('Init error: ' + err.message, 'error');
    notify(err.message, 'error', 'Lỗi khởi tạo');
  }
}

async function bootstrapDashboard() {
  isBootstrapping = true;
  renderAccounts();
  const logBox = document.getElementById('log-box');
  if (logBox && logBox.childElementCount === 0) {
    logBox.innerHTML = '<div class="log-placeholder"><span class="spinner"></span> Đang tải nhật ký &amp; kết nối SSE realtime...</div>';
  }
  try {
    const cfg = await api('/api/config');
    isBootstrapping = false;
    if (cfg.user) applyCurrentUser(cfg.user);
    globalRunning = Boolean(cfg.isRunning);
    if (cfg.liveState) applyLiveSnapshot(cfg.liveState, true);
    syncRunControls();
    document.getElementById('stat-db').textContent = cfg.dbConfigured ? 'SUPABASE OK' : 'NO DB';
    accounts = cfg.accounts || [];
    updateProxyBadge(cfg.proxy);
    updateNonecapBadge(cfg.nonecap || {});
    connectSSE();
    if (cfg.proxy) {
      testProxyIp(true);
    } else {
      document.getElementById('stat-ip').textContent = 'CHƯA GẮN PROXY';
    }
    if (currentUser?.role === 'admin') loadAdminUsers();
    await reloadAllAccounts();
  } catch (err) {
    isBootstrapping = false;
    renderAccounts();
    appendLog('Init error: ' + err.message, 'error');
    notify(err.message, 'error', 'Lỗi khởi tạo');
    connectSSE();
  }
}

function connectSSE() {
  if (sseConnection) {
    try { sseConnection.close(); } catch {}
  }
  const es = new EventSource('/api/events');
  sseConnection = es;
  es.addEventListener('live-snapshot', (e) => {
    const snap = JSON.parse(e.data);
    applyLiveSnapshot(snap, true);
    const logBox = document.getElementById('log-box');
    const ph = logBox?.querySelector('.log-placeholder');
    if (ph && (!snap.recentLogs || snap.recentLogs.length === 0)) {
      ph.innerHTML = 'Đã kết nối Live Console — sẵn sàng nhận log realtime.';
    }
  });
  es.addEventListener('log', (e) => {
    const d = JSON.parse(e.data);
    appendLog(d.message, d.type, d.timestamp);
  });
  es.addEventListener('proxy-update', (e) => {
    const d = JSON.parse(e.data);
    updateProxyBadge(d.proxy);
  });
  es.addEventListener('nonecap-update', (e) => {
    updateNonecapBadge(JSON.parse(e.data));
  });
  es.addEventListener('status', (e) => {
    const d = JSON.parse(e.data);
    globalRunning = Boolean(d.isRunning);
    if (!globalRunning) clearRunningQuestStates();
    syncRunControls();
    renderAccounts();
  });
  es.addEventListener('quests-start', (e) => {
    const d = JSON.parse(e.data);
    const accId = Number(d.accountId);
    if (accId) runningAccountIds.add(accId);
    globalRunning = true;
    syncRunControls();
    if (accId && Array.isArray(d.quests) && accountDetails[accId]) {
      const detail = accountDetails[accId];
      const list = [...(detail.quests || []), ...(detail.claimableQuests || [])];
      for (const lq of d.quests) {
        const q = list.find((item) => item.id === lq.id);
        if (q && lq.state) q.uiState = lq.state;
      }
    }
    renderAccounts();
  });
  es.addEventListener('quest-progress', (e) => {
    const d = JSON.parse(e.data);
    updateQuestRow(Number(d.accountId), d.questId, { progress: d.progress, target: d.target });
  });
  es.addEventListener('quest-state', (e) => {
    const d = JSON.parse(e.data);
    updateQuestRow(Number(d.accountId), d.questId, { state: d.state });
  });
  es.addEventListener('orb-update', (e) => {
    const d = JSON.parse(e.data);
    const accId = Number(d.accountId);
    if (accId && typeof d.balance === 'number') {
      applyOrbUpdate(accId, d.balance);
    }
  });
}

function applyOrbUpdate(accountId, newBalance) {
  const detail = accountDetails[accountId];
  if (!detail) return;
  const prev = typeof detail.balance === 'number' ? detail.balance : newBalance;
  const diff = newBalance - prev;
  detail.balance = newBalance;
  if (diff > 0) {
    detail.lastOrbGain = diff;
    detail.orbFlashUntil = Date.now() + 4500;
    setTimeout(() => {
      if (accountDetails[accountId] && Date.now() >= (accountDetails[accountId].orbFlashUntil || 0)) {
        accountDetails[accountId].lastOrbGain = 0;
        renderAccounts();
      }
    }, 4600);
  }
  updateHeaderTotals();
  renderAccounts();
}

function copyAccountId(id) {
  if (!id || id === 'N/A') return;
  navigator.clipboard?.writeText(id)
    .then(() => notify(`Đã copy ID: ${id}`, 'info', 'Copied', 2200))
    .catch(() => {});
}

function updateQuestRow(accountId, questId, patch) {
  const detail = accountDetails[accountId];
  if (!detail) return;
  const list = [...(detail.quests || []), ...(detail.claimableQuests || [])];
  const q = list.find((item) => item.id === questId);
  if (!q) return;
  const wasDone = Boolean(q.isCompleted || (q.target > 0 && q.progress >= q.target));
  if (typeof patch.progress === 'number') q.progress = patch.progress;
  if (typeof patch.target === 'number') q.target = patch.target;
  if (q.target > 0 && q.progress >= q.target) q.isCompleted = true;
  const nowDone = Boolean(q.isCompleted || (q.target > 0 && q.progress >= q.target));

  if (!patch.state && wasDone === nowDone) {
    const rowEl = document.querySelector(`tr[data-acc-id="${accountId}"][data-quest-id="${CSS.escape(questId)}"]`);
    if (rowEl) {
      const pct = q.target > 0 ? Math.min(100, Math.round((q.progress / q.target) * 100)) : 0;
      const textEl = rowEl.querySelector('.q-prog-text');
      const fillEl = rowEl.querySelector('.progress-fill');
      if (textEl) textEl.textContent = `${q.progress} / ${q.target} (${pct}%)`;
      if (fillEl) {
        fillEl.style.width = `${pct}%`;
        if (nowDone) fillEl.classList.add('done');
      }
      return;
    }
  }

  if (patch.state) {
    q.uiState = patch.state;
    if (patch.state === 'working' || patch.state === 'claiming') {
      runningAccountIds.add(accountId);
    } else if (patch.state === 'claimed') {
      q.isClaimed = true;
      q.isCompleted = true;
    }
  }
  const hasActive = list.some((item) => item.uiState === 'working' || item.uiState === 'claiming');
  if (!hasActive && !globalRunning) {
    runningAccountIds.delete(accountId);
  }
  renderAccounts();
}

function updateHeaderTotals() {
  document.getElementById('stat-accounts').textContent = String(accounts.length);
  let orbs = 0;
  for (const a of accounts) {
    orbs += accountDetails[a.id]?.balance || 0;
  }
  document.getElementById('stat-orbs').textContent = orbs.toLocaleString();
}

async function saveProxy() {
  try {
    const val = document.getElementById('proxy-input').value.trim();
    const res = await api('/api/proxy', { method: 'POST', body: JSON.stringify({ proxy: val }) });
    document.getElementById('proxy-input').value = '';
    updateProxyBadge(res.proxy);
    notify('Đã lưu Proxy riêng vào Supabase', 'success');
    await testProxyIp();
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function clearProxy() {
  const ok = await customConfirm({
    title: 'Xóa Proxy riêng',
    message: 'Tắt proxy và chuyển toàn bộ request của tài khoản bạn về IP trực tiếp của server?',
    confirmText: 'Xóa Proxy',
  });
  if (!ok) return;
  try {
    await api('/api/proxy', { method: 'POST', body: JSON.stringify({ proxy: '' }) });
    document.getElementById('proxy-input').value = '';
    updateProxyBadge(null);
    document.getElementById('stat-ip').textContent = 'CHƯA GẮN PROXY';
    notify('Đã xóa proxy riêng', 'info');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function testProxyIp(silent = false) {
  try {
    const res = await api('/api/proxy/ip');
    if (res.direct) {
      document.getElementById('stat-ip').textContent = 'CHƯA GẮN PROXY';
      if (!silent) notify('Bạn chưa gắn proxy để kiểm tra quốc gia', 'info', 'Chưa có Proxy');
      return;
    }
    if (res.success && (res.country || res.countryCode)) {
      const label = [res.countryCode, res.country].filter(Boolean).join(' · ');
      document.getElementById('stat-ip').textContent = label;
      if (!silent) notify('Quốc gia proxy hiện tại: ' + label, 'success', 'Kết nối thành công');
    } else {
      document.getElementById('stat-ip').textContent = 'LỖI PROXY';
      if (!silent) notify(res.error || 'Không kết nối được qua proxy', 'error', 'Proxy lỗi');
    }
  } catch (err) {
    if (!silent) notify(err.message, 'error');
  }
}

function updateNonecapBadge(state) {
  nonecapState = {
    envKey: Boolean(state?.envKey),
    activeCount: Number(state?.activeCount) || 0,
    keys: Array.isArray(state?.keys) ? state.keys : [],
  };
  const badge = document.getElementById('nonecap-badge');
  if (nonecapState.activeCount > 0) {
    badge.textContent = `ACTIVE ${nonecapState.activeCount} KEY`;
    badge.className = 'badge badge-green';
  } else if (nonecapState.keys.length > 0) {
    badge.textContent = 'KEY KHÔNG KHẢ DỤNG';
    badge.className = 'badge badge-red';
  } else {
    badge.textContent = 'Chưa cấu hình';
    badge.className = 'badge badge-amber';
  }
  document.getElementById('nonecap-summary').textContent = '';
  renderNonecapList();
}

function renderNonecapList() {
  const box = document.getElementById('nonecap-list');
  if (!box) return;
  const keys = nonecapState.keys || [];
  if (!keys.length) {
    box.className = 'muted';
    box.innerHTML = 'Chưa có key nào. Thêm key để bật tự động giải hCaptcha khi claim và đăng nhập.';
    return;
  }
  box.className = 'nc-list';
  box.innerHTML = keys.map((k) => {
    const statusClass = k.status === 'active' ? 'nc-active' : k.status === 'exhausted' ? 'nc-exhausted' : 'nc-invalid';
    const statusBadge =
      k.status === 'active'
        ? '<span class="badge badge-green">● ACTIVE</span>'
        : k.status === 'exhausted'
        ? '<span class="badge badge-amber">⚠ HẾT QUOTA</span>'
        : '<span class="badge badge-red">✖ LỖI KEY</span>';
    const planBadge = k.planName ? `<span class="badge badge-cyan">${escapeHtml(k.planName)}</span>` : '';
    const creditsText =
      k.creditsBalance !== null && k.creditsBalance !== undefined
        ? `${Number(k.creditsBalance).toLocaleString()} credits`
        : '—';
    const usedText = `${Number(k.usedCount || 0).toLocaleString()} lượt`;
    const dailyHtml =
      k.remainingToday !== null && k.remainingToday !== undefined
        ? `<div class="nc-metric">
            <div class="nc-metric-label">Hôm nay</div>
            <div class="nc-metric-val">${Number(k.remainingToday).toLocaleString()}${k.dailySolves ? ' / ' + Number(k.dailySolves).toLocaleString() : ''} lượt</div>
          </div>`
        : '';
    const emailHtml = k.email
      ? `<div class="nc-metric" style="grid-column: span 2;" title="${escapeHtml(k.email)}">
          <div class="nc-metric-label">Tài khoản NoneCap</div>
          <div class="nc-metric-val email">${escapeHtml(k.email)}</div>
        </div>`
      : '';
    let updatedText = '—';
    if (k.updatedAt) {
      const dt = new Date(k.updatedAt);
      if (!Number.isNaN(dt.getTime())) updatedText = dt.toLocaleTimeString('vi-VN');
    }
    const errHtml = k.lastError ? `<div class="nc-error-bar">⚠ ${escapeHtml(k.lastError)}</div>` : '';

    return `<div class="nc-key-card ${statusClass}">
      <div class="nc-card-top">
        <div class="nc-key-left">
          <span class="nc-index">#${k.index + 1}</span>
          <span class="nc-key-code">${escapeHtml(k.maskedKey)}</span>
          ${statusBadge}
          ${planBadge}
        </div>
        <button class="btn btn-sm btn-red" data-action="delete-nonecap-key" data-key-index="${k.index}">Xóa</button>
      </div>
      <div class="nc-metrics">
        <div class="nc-metric">
          <div class="nc-metric-label">Số dư Credits</div>
          <div class="nc-metric-val credits">${creditsText}</div>
        </div>
        <div class="nc-metric">
          <div class="nc-metric-label">Đã giải</div>
          <div class="nc-metric-val">${usedText}</div>
        </div>
        ${dailyHtml}
        ${emailHtml}
        <div class="nc-metric">
          <div class="nc-metric-label">Cập nhật lúc</div>
          <div class="nc-metric-val">${escapeHtml(updatedText)}</div>
        </div>
      </div>
      ${errHtml}
    </div>`;
  }).join('');
}

async function saveNonecapKeys() {
  try {
    const raw = document.getElementById('nonecap-input').value.trim();
    if (!raw) return notify('Vui lòng dán ít nhất 1 NoneCap key', 'warn');
    notify('Đang xác minh key qua NoneCap /v1/me...', 'info');
    const res = await api('/api/nonecap-keys', { method: 'POST', body: JSON.stringify({ keys: raw }) });
    document.getElementById('nonecap-input').value = '';
    updateNonecapBadge(res);
    const failed = (res.results || []).filter((r) => !r.ok);
    if (failed.length) {
      notify(`Đã lưu ${(res.results || []).length} key, ${failed.length} key không xác minh được: ${failed[0].error || failed[0].status}`, 'warn', 'NoneCap', 6000);
    } else {
      notify('Đã lưu và xác minh NoneCap key', 'success');
    }
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function refreshNonecapKeys() {
  try {
    const res = await api('/api/nonecap-keys/check-all', { method: 'POST', body: JSON.stringify({}) });
    updateNonecapBadge(res);
    notify('Đã cập nhật số dư / trạng thái NoneCap', 'success');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function clearNonecapKeys() {
  const ok = await customConfirm({
    title: 'Xóa toàn bộ NoneCap key',
    message: 'Xóa tất cả NoneCap key của bạn khỏi Supabase? Sau đó claim gặp captcha sẽ phải nhận thủ công.',
    confirmText: 'Xóa tất cả',
  });
  if (!ok) return;
  try {
    const res = await api('/api/nonecap-keys', { method: 'POST', body: JSON.stringify({ keys: [] }) });
    updateNonecapBadge(res);
    notify('Đã xóa toàn bộ NoneCap key', 'info');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function deleteNonecapKey(index) {
  try {
    const res = await api('/api/nonecap-keys/delete', { method: 'POST', body: JSON.stringify({ index }) });
    updateNonecapBadge(res);
    notify('Đã xóa NoneCap key', 'info');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function reloadAllAccounts() {
  const reloadBtn = document.getElementById('btn-reload-all');
  if (reloadBtn) {
    reloadBtn.disabled = true;
    reloadBtn.innerHTML = '<span class="spinner"></span> Đang tải...';
  }
  for (const acc of accounts) {
    const prev = accountDetails[acc.id];
    accountDetails[acc.id] = {
      ...(prev || { quests: [], claimableQuests: [], balance: 0 }),
      loading: true,
      error: null,
    };
  }
  updateHeaderTotals();
  renderAccounts();

  await Promise.allSettled(
    accounts.map(async (acc) => {
      try {
        const res = await api('/api/account-info', { method: 'POST', body: JSON.stringify({ accountId: acc.id }) });
        if (res.success) {
          accountDetails[acc.id] = { ...res.data, loading: false };
        } else {
          accountDetails[acc.id] = { error: 'Không tải được dữ liệu tài khoản', quests: [], claimableQuests: [], balance: 0, loading: false };
        }
      } catch (err) {
        accountDetails[acc.id] = { error: err.message, quests: [], claimableQuests: [], balance: 0, loading: false };
      }
      updateHeaderTotals();
      if (lastLiveSnapshot) {
        applyLiveSnapshot(lastLiveSnapshot, false);
      } else {
        renderAccounts();
      }
    })
  );

  if (reloadBtn) {
    reloadBtn.disabled = false;
    reloadBtn.textContent = '↻ Tải lại Quest';
  }
}

function renderStateBadge(q) {
  const s = q.uiState;
  if (s === 'claimed' || q.isClaimed) return '<span class="badge badge-green">✓ ĐÃ NHẬN</span>';
  if (s === 'claiming') return '<span class="badge badge-cyan">⏳ ĐANG CLAIM</span>';
  if (s === 'working') return '<span class="badge badge-cyan">● ĐANG CHẠY</span>';
  if (s === 'captcha_required') return '<span class="badge badge-amber">⚠ CẦN CAPTCHA (KIỂM TRA NONECAP)</span>';
  if (s === 'claim_failed') return '<span class="badge badge-amber">⚠ CLAIM SAU</span>';
  if (s === 'failed') return '<span class="badge badge-red">✖ LỖI</span>';
  if (q.isCompleted) return '<span class="badge badge-green">✓ XONG (CHỜ CLAIM)</span>';
  return '<span class="badge">CHỜ</span>';
}

function renderAccounts() {
  const root = document.getElementById('accounts-container');
  if (isBootstrapping) {
    root.innerHTML = `<div class="account-box">
      <div class="loading-banner"><span class="spinner"></span> Đang tải danh sách tài khoản &amp; đồng bộ trạng thái từ server...</div>
      <div style="padding:0 18px 18px; display:flex; flex-direction:column; gap:10px;">
        <div class="skeleton-line" style="width:42%;"></div>
        <div class="skeleton-line" style="width:88%;"></div>
        <div class="skeleton-line" style="width:74%;"></div>
      </div>
    </div>`;
    return;
  }
  if (!accounts.length) {
    root.innerHTML = '<div class="card muted">Bạn chưa thêm tài khoản Discord nào. Nhấn "+ Thêm Token" hoặc "+ Đăng nhập TK/MK" để bắt đầu.</div>';
    return;
  }
  root.innerHTML = accounts.map((acc) => {
    const d = accountDetails[acc.id];
    const isLoadingAcc = Boolean(d?.loading);
    const allQuests = [...(d?.claimableQuests || []), ...(d?.quests || [])];
    const isAccRunning =
      runningAccountIds.has(acc.id) ||
      allQuests.some((q) => q.uiState === 'working' || q.uiState === 'claiming');
    const rows = isLoadingAcc && allQuests.length === 0
      ? `<tr><td colspan="6">
          <div class="loading-banner" style="padding:6px 0;"><span class="spinner"></span> Đang tải nhiệm vụ &amp; số dư Orbs từ Discord...</div>
          <div style="display:flex; flex-direction:column; gap:8px; margin-top:4px;">
            <div class="skeleton-line" style="width:72%;"></div>
            <div class="skeleton-line" style="width:56%;"></div>
          </div>
        </td></tr>`
      : allQuests.length
      ? allQuests.map((q) => {
          const pct = q.target > 0 ? Math.min(100, Math.round((q.progress / q.target) * 100)) : 0;
          const isDone = q.isCompleted || (q.target > 0 && pct >= 100);
          const isClaimed = q.isClaimed || q.uiState === 'claimed';
          const isWorking = q.uiState === 'working';
          const isClaiming = q.uiState === 'claiming';
          let actionsHtml = '';
          if (isWorking) {
            actionsHtml = '<span class="muted" style="font-size:11px;">Đang chạy...</span>';
          } else if (isClaiming) {
            actionsHtml = '<span class="muted" style="font-size:11px;">Đang claim...</span>';
          } else if (isClaimed) {
            actionsHtml = '<span class="muted" style="font-size:11px;">Hoàn tất</span>';
          } else {
            const runBtn = !isDone
              ? `<button class="btn btn-sm btn-green" ${isAccRunning ? 'disabled' : ''} data-action="run-single" data-acc-id="${acc.id}" data-quest-id="${escapeHtml(q.id)}">▶ Chạy</button>`
              : '';
            const claimBtn = isDone && !isClaimed
              ? `<button class="btn btn-sm btn-violet" data-action="claim-quest" data-acc-id="${acc.id}" data-quest-id="${escapeHtml(q.id)}">★ Claim</button>`
              : '';
            actionsHtml = `${runBtn}${claimBtn}`;
          }
          return `<tr data-acc-id="${acc.id}" data-quest-id="${escapeHtml(q.id)}">
            <td>${escapeHtml(q.name)}</td>
            <td><span class="badge">${escapeHtml(q.taskType || '-')}</span></td>
            <td>${escapeHtml(q.reward || '-')}</td>
            <td class="progress-wrap">
              <div class="q-prog-text" style="font-family:'Share Tech Mono',monospace;font-size:11px;">${q.progress} / ${q.target} (${pct}%)</div>
              <div class="progress-bar"><div class="progress-fill ${isDone ? 'done' : ''}" style="width:${pct}%"></div></div>
            </td>
            <td>${renderStateBadge(q)}</td>
            <td>
              <div class="row" style="gap:6px;">
                ${actionsHtml}
              </div>
            </td>
          </tr>`;
        }).join('')
      : `<tr><td colspan="6" class="muted">${d?.error ? 'Lỗi tải tài khoản: ' + escapeHtml(d.error) : 'Không có nhiệm vụ đang chờ.'}</td></tr>`;

    const displayName = d?.user?.global_name || d?.user?.username || acc.label;
    const handle = d?.user?.username ? `@${d.user.username}` : '';
    const userId = d?.user?.id || 'N/A';
    const avatarUrl =
      d?.user?.id && d?.user?.avatar
        ? `https://cdn.discordapp.com/avatars/${encodeURIComponent(d.user.id)}/${encodeURIComponent(d.user.avatar)}.png?size=64`
        : null;
    const initial = (displayName || '?').trim().charAt(0).toUpperCase();
    const avatarHtml = avatarUrl
      ? `<img class="account-avatar" src="${avatarUrl}" data-fallback-initial="${escapeHtml(initial)}" alt="">`
      : `<div class="account-avatar-fallback">${escapeHtml(initial)}</div>`;
    const isOrbFlash = Boolean(d?.orbFlashUntil && Date.now() < d.orbFlashUntil);
    const orbGainHtml =
      isOrbFlash && d?.lastOrbGain > 0
        ? `<span class="orb-gain">+${d.lastOrbGain.toLocaleString()}</span>`
        : '';

    const accActionBtn = isAccRunning
      ? `<span class="badge badge-cyan">● ĐANG CHẠY</span><button class="btn btn-sm btn-red" data-action="stop-all">■ Dừng</button>`
      : `<button class="btn btn-sm btn-green" ${globalRunning ? 'disabled' : ''} data-action="run-account" data-acc-id="${acc.id}">▶ Chạy acc này</button>`;

    return `<div class="account-box">
      <div class="account-header">
        <div class="account-identity">
          ${avatarHtml}
          <div class="account-info">
            <div class="account-name-row">
              <span class="account-name">${escapeHtml(displayName)}</span>
              ${handle ? `<span class="account-handle">${escapeHtml(handle)}</span>` : ''}
            </div>
            <div class="account-chips">
              <span class="id-chip" title="Nhấn để copy ID" data-action="copy-id" data-copy-id="${escapeHtml(userId)}">ID ${escapeHtml(userId)}</span>
              <span class="quest-count-chip">${isLoadingAcc ? '<span class="spinner" style="width:10px;height:10px;border-width:1.5px;"></span> Đang tải...' : `${allQuests.length} nhiệm vụ`}</span>
            </div>
          </div>
        </div>
        <div class="account-header-right">
          <div class="orb-pill ${isOrbFlash ? 'orb-flash' : ''}" title="Điểm Orbs cập nhật realtime">
            <span class="orb-icon">✦</span>
            <div>
              <div class="orb-label">Orbs</div>
              <div class="orb-value">${(d?.balance || 0).toLocaleString()}</div>
            </div>
            ${orbGainHtml}
          </div>
          <div class="row">
            ${accActionBtn}
            <button class="btn btn-sm btn-red" ${isAccRunning ? 'disabled' : ''} data-action="delete-account" data-acc-id="${acc.id}">Xóa</button>
          </div>
        </div>
      </div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Nhiệm vụ</th><th>Loại</th><th>Phần thưởng</th><th>Tiến trình</th><th>Trạng thái</th><th>Hành động</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>`;
  }).join('');
}

async function addTokens() {
  try {
    const token = document.getElementById('token-input').value.trim();
    const label = document.getElementById('token-label').value.trim();
    if (!token) return notify('Vui lòng nhập ít nhất 1 Discord token', 'warn');
    const res = await api('/api/accounts/add', { method: 'POST', body: JSON.stringify({ token, label, verify: true }) });
    accounts = res.accounts || [];
    const failed = (res.results || []).filter((r) => !r.success);
    document.getElementById('token-input').value = '';
    document.getElementById('token-label').value = '';
    closeModal('modal-token');
    if (failed.length) {
      notify(`Lưu xong, nhưng ${failed.length} token không hợp lệ`, 'warn');
    } else {
      notify('Đã xác thực và lưu tài khoản vào Supabase', 'success');
    }
    await reloadAllAccounts();
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function submitLogin() {
  try {
    const label = document.getElementById('login-label').value.trim();
    if (mfaPending) {
      const code = document.getElementById('mfa-code').value.trim();
      const mfaType = document.getElementById('mfa-type').value;
      if (!code) return notify('Vui lòng nhập mã 2FA', 'warn');
      const res = await api('/api/auth/mfa', {
        method: 'POST',
        body: JSON.stringify({ ...mfaPending, code, mfaType, label }),
      });
      accounts = res.accounts || [];
      closeLoginModal();
      notify('Đăng nhập 2FA thành công & đã lưu vào Supabase', 'success');
      await reloadAllAccounts();
      return;
    }
    const login = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-pass').value;
    if (!login || !password) return notify('Vui lòng nhập đầy đủ Email/SĐT và Mật khẩu', 'warn');
    const res = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ login, password, label }),
    });
    if (res.mfaRequired) {
      mfaPending = {
        ticket: res.ticket,
        loginInstanceId: res.loginInstanceId,
        totp: Boolean(res.totp),
        sms: Boolean(res.sms),
        backup: Boolean(res.backup),
      };
      document.getElementById('mfa-methods-info').textContent =
        `Discord hỗ trợ: TOTP=${mfaPending.totp ? 'Có' : 'Không'} · SMS=${mfaPending.sms ? 'Có' : 'Không'} · Backup=${mfaPending.backup ? 'Có' : 'Không'}`;
      document.getElementById('mfa-section').style.display = 'flex';
      document.getElementById('btn-login-submit').textContent = 'Xác nhận 2FA';
      toggleSmsSendBtn();
      notify('Tài khoản bật 2FA — kiểm tra phương thức hỗ trợ trong khung đăng nhập', 'info', 'Yêu cầu 2FA');
      return;
    }
    accounts = res.accounts || [];
    closeLoginModal();
    notify('Đăng nhập thành công & đã lưu vào Supabase', 'success');
    await reloadAllAccounts();
  } catch (err) {
    notify(err.message, 'error', 'Đăng nhập thất bại', 5500);
  }
}

async function deleteAccount(accountId) {
  const ok = await customConfirm({
    title: 'Xóa tài khoản',
    message: 'Bạn có chắc muốn xóa tài khoản này khỏi cơ sở dữ liệu Supabase?',
    confirmText: 'Xóa tài khoản',
  });
  if (!ok) return;
  try {
    const res = await api('/api/accounts/delete', { method: 'POST', body: JSON.stringify({ accountId }) });
    accounts = res.accounts || [];
    delete accountDetails[accountId];
    updateHeaderTotals();
    renderAccounts();
    notify('Đã xóa tài khoản khỏi Supabase', 'info');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function runAll() {
  try {
    const mode = document.getElementById('run-mode').value;
    await api('/api/run', { method: 'POST', body: JSON.stringify({ mode }) });
    globalRunning = true;
    syncRunControls();
    renderAccounts();
    notify('Đã bắt đầu chạy tất cả tài khoản', 'success');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function runForAccount(accountId) {
  try {
    const mode = document.getElementById('run-mode').value;
    await api('/api/run', { method: 'POST', body: JSON.stringify({ mode, targetAccountId: accountId }) });
    globalRunning = true;
    runningAccountIds.add(accountId);
    syncRunControls();
    renderAccounts();
    notify('Đã bắt đầu chạy nhiệm vụ cho tài khoản', 'success');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function runSingle(accountId, questId) {
  try {
    await api('/api/run', { method: 'POST', body: JSON.stringify({ targetAccountId: accountId, targetQuestId: questId }) });
    updateQuestRow(accountId, questId, { state: 'working' });
    notify('Đã khởi chạy quest lẻ', 'info');
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function claimQuest(accountId, questId) {
  try {
    updateQuestRow(accountId, questId, { state: 'claiming' });
    const res = await api('/api/claim-quest', { method: 'POST', body: JSON.stringify({ accountId, questId }) });
    if (res.success) {
      updateQuestRow(accountId, questId, { state: 'claimed' });
      if (typeof res.balance === 'number') applyOrbUpdate(accountId, res.balance);
      notify('Nhận quà thành công!', 'success');
    } else {
      const isCap = res.outcome?.status === 'captcha_required';
      updateQuestRow(accountId, questId, { state: isCap ? 'captcha_required' : 'claim_failed' });
      notify(res.outcome?.error || 'Claim thất bại', isCap ? 'warn' : 'error', isCap ? 'Chưa giải được CAPTCHA' : 'Claim thất bại', 5500);
    }
  } catch (err) {
    notify(err.message, 'error');
  }
}

async function stopAll() {
  try {
    await api('/api/stop', { method: 'POST' });
    globalRunning = false;
    clearRunningQuestStates();
    syncRunControls();
    renderAccounts();
    notify('Đã gửi lệnh dừng toàn bộ tiến trình', 'warn');
  } catch (err) {
    notify(err.message, 'error');
  }
}

// Event delegation — zero inline event handlers for strict CSP script-src 'self'
document.addEventListener('click', (e) => {
  const backdrop = e.target.closest?.('.modal-backdrop');
  if (backdrop && e.target === backdrop) {
    if (backdrop.id === 'modal-login') closeLoginModal();
    else if (backdrop.id === 'modal-confirm') resolveConfirm(false);
    else closeModal(backdrop.id);
    return;
  }

  const el = e.target.closest?.('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  switch (action) {
    case 'switch-tab': switchTab(el.dataset.tab); break;
    case 'toggle-web-auth-pass': toggleWebAuthPass(); break;
    case 'logout': logoutWebAuth(); break;
    case 'load-admin-users': loadAdminUsers(); break;
    case 'load-key-pool': loadKeyPool(); break;
    case 'check-all-key-pool': checkAllKeyPool(); break;
    case 'purge-dead-key-pool': purgeDeadKeyPool(); break;
    case 'import-key-pool': importKeyPool(); break;
    case 'assign-key-pool': assignSingleKeyPool(Number(el.dataset.keyId)); break;
    case 'revoke-key-pool': revokeKeyPool(Number(el.dataset.keyId)); break;
    case 'delete-key-pool': deleteKeyPool(Number(el.dataset.keyId)); break;
    case 'admin-reset-pass': resetAdminUserPass(Number(el.dataset.userId), el.dataset.username || ''); break;
    case 'admin-toggle-user': toggleAdminUser(Number(el.dataset.userId), el.dataset.nextActive === '1'); break;
    case 'admin-delete-user': deleteAdminUser(Number(el.dataset.userId), el.dataset.username || ''); break;
    case 'save-proxy': saveProxy(); break;
    case 'test-proxy-ip': testProxyIp(); break;
    case 'clear-proxy': clearProxy(); break;
    case 'save-nonecap-keys': saveNonecapKeys(); break;
    case 'refresh-nonecap-keys': refreshNonecapKeys(); break;
    case 'clear-nonecap-keys': clearNonecapKeys(); break;
    case 'delete-nonecap-key': deleteNonecapKey(Number(el.dataset.keyIndex)); break;
    case 'reload-all': reloadAllAccounts(); break;
    case 'run-all': runAll(); break;
    case 'stop-all': stopAll(); break;
    case 'open-modal': openModal(el.dataset.modal); break;
    case 'close-modal': closeModal(el.dataset.modal); break;
    case 'close-login-modal': closeLoginModal(); break;
    case 'add-tokens': addTokens(); break;
    case 'send-mfa-sms': sendMfaSms(); break;
    case 'submit-login': submitLogin(); break;
    case 'resolve-confirm': resolveConfirm(el.dataset.val === '1'); break;
    case 'clear-logs': {
      const logBox = document.getElementById('log-box');
      if (logBox) logBox.innerHTML = '';
      break;
    }
    case 'run-account': runForAccount(Number(el.dataset.accId)); break;
    case 'delete-account': deleteAccount(Number(el.dataset.accId)); break;
    case 'run-single': runSingle(Number(el.dataset.accId), el.dataset.questId); break;
    case 'claim-quest': claimQuest(Number(el.dataset.accId), el.dataset.questId); break;
    case 'copy-id': copyAccountId(el.dataset.copyId); break;
  }
});

document.addEventListener('submit', (e) => {
  const form = e.target;
  if (form.id === 'form-web-auth') submitWebAuthLogin(e);
  else if (form.id === 'form-admin-create-user') createAdminUser(e);
  else if (form.id === 'form-key-pool-assign-bulk') assignBulkKeyPool(e);
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'mfa-type') toggleSmsSendBtn();
});

document.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (img?.tagName === 'IMG' && img.classList.contains('account-avatar')) {
      const fb = document.createElement('div');
      fb.className = 'account-avatar-fallback';
      fb.textContent = img.dataset.fallbackInitial || '?';
      img.replaceWith(fb);
    }
  },
  true
);

init();
