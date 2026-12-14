const STUDYKART_BRAND_NAME = 'StudyKart Print QR';
const STUDYKART_LOGO_SVG = '<img src="/assets/logo.svg" alt="StudyKart Print QR" style="width:100%;height:100%;object-fit:contain;display:block;" />';

function resolveDisplayShopName(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean === 'StudyKart' || clean === 'Study Card Print') return STUDYKART_BRAND_NAME;
  return clean;
}

const state = {
  jobs: [],
  session: null,
  currentAdmin: null,
  authToken: '',
  editingUserId: null,
  editingUserAccount: null,
  editingUserLogo: undefined,
  ownLogoDraft: undefined,
  newAccLogoDraft: '',
  pendingResetTargetUserId: null,
  config: {
    setupCompleted: false,
    connectionMode: 'usb',
    autoPrint: true,
    autoDelete: true,
    defaultDuplex: false,
    requireAccountLogin: false,
    bwPrinter: '',
    colorPrinter: '',
    shopName: STUDYKART_BRAND_NAME,
  },
  printers: [],
  wizardMode: 'usb',
  idFrontImg: null,
  idBackImg: null,
  passImg: null,
  pdfImages: [],
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Non-blocking toast notification (prevents native Win32 Electron alert() from breaking input/textarea keyboard focus)
function showAppToast(msg, isError = false) {
  const existing = document.getElementById('skAppToast');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.id = 'skAppToast';
  el.className = `sk-toast${isError ? ' error' : ''}`;
  el.textContent = String(msg || '');
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

window.alert = (msg) => {
  const text = String(msg || '');
  const looksErr = /fail|error|invalid|unable|required|disabled|forbidden|expired/i.test(text);
  showAppToast(text, looksErr);
};

const SUSPENDED_LOCK_MSG = 'Your account has been suspended. Please contact admin.';

function decodeJwtSub(token) {
  try {
    if (!token || typeof token !== 'string') return null;
    const part = token.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json);
    return payload?.sub ? String(payload.sub) : null;
  } catch {
    return null;
  }
}

function getActiveAuthAccountId() {
  if (state.currentAdmin?.id) return state.currentAdmin.id;
  try {
    const cached = JSON.parse(localStorage.getItem('sk_desk_user') || 'null');
    if (cached?.id) return cached.id;
  } catch {}
  return decodeJwtSub(state.authToken);
}

function isAccountSuspendedLocked() {
  return Boolean(document.getElementById('accountSuspendedLockModal')?.classList.contains('open'));
}

function setWorkspaceInert(locked) {
  document.querySelectorAll('body > header, body > main, body > #globalBroadcastBanner').forEach((el) => {
    if (locked) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  });
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    if (m.id === 'accountSuspendedLockModal') return;
    if (locked) m.setAttribute('inert', '');
    else m.removeAttribute('inert');
  });
}

function showAccountSuspendedLock(message = SUSPENDED_LOCK_MSG) {
  const modal = document.getElementById('accountSuspendedLockModal');
  const msgEl = document.getElementById('suspendedLockMessage');
  if (msgEl) {
    msgEl.textContent = SUSPENDED_LOCK_MSG;
  }
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    if (m.id === 'accountSuspendedLockModal') return;
    if (m.id === 'desktopLoginGate' && !state.authToken) return;
    m.classList.remove('open');
  });
  setWorkspaceInert(true);
  if (modal) modal.classList.add('open');
  const recheckBtn = document.getElementById('btnSuspendedRecheck');
  if (recheckBtn) recheckBtn.style.display = state.authToken ? '' : 'none';
}

function hideAccountSuspendedLock() {
  const modal = document.getElementById('accountSuspendedLockModal');
  if (modal) modal.classList.remove('open');
  setWorkspaceInert(false);
}

function forceAccountLogout(message = SUSPENDED_LOCK_MSG, { isExpired = false } = {}) {
  const hadAuth = Boolean(state.authToken || state.currentAdmin);
  hideAccountSuspendedLock();
  localStorage.removeItem('sk_desk_user');
  localStorage.removeItem('sk_auth_token');
  sessionStorage.removeItem('sk_desk_user');
  sessionStorage.removeItem('sk_auth_token');
  state.currentAdmin = null;
  state.authToken = '';
  state.session = null;
  clearWorkspaceToolsAndQueue();
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    if (m.id !== 'desktopLoginGate') m.classList.remove('open');
  });
  const passInput = document.getElementById('deskLoginPass');
  if (passInput) passInput.value = '';
  const errEl = document.getElementById('deskLoginErr');
  if (errEl) {
    errEl.textContent = message;
    errEl.style.display = 'block';
  }
  const gate = document.getElementById('desktopLoginGate');
  if (gate) gate.classList.add('open');
  showAppToast(isExpired ? 'Account premium expired. Please sign in to renew your subscription.' : message, true);
  if (hadAuth && typeof reconnectEvents === 'function') {
    reconnectEvents();
  }
}

async function applyLiveAccountUpdate(acc, { reloadSession = true } = {}) {
  if (!acc) return;
  const activeId = getActiveAuthAccountId();
  const activeUser = state.currentAdmin?.username || (() => {
    try { return JSON.parse(localStorage.getItem('sk_desk_user') || 'null')?.username || null; } catch { return null; }
  })();
  const isSameUser =
    (acc.id && activeId && acc.id === activeId) ||
    (acc.username && activeUser && acc.username === activeUser);
  if (!isSameUser) return;

  if (acc.status !== 'active') {
    state.currentAdmin = acc;
    localStorage.setItem('sk_desk_user', JSON.stringify(acc));
    showAccountSuspendedLock(SUSPENDED_LOCK_MSG);
    return;
  }
  if (acc.validUntil && new Date(acc.validUntil).getTime() <= Date.now()) {
    forceAccountLogout('Account premium has expired. Please sign in to renew your subscription.', { isExpired: true });
    return;
  }

  const wasLocked = isAccountSuspendedLocked();
  if (wasLocked) {
    hideAccountSuspendedLock();
    document.getElementById('desktopLoginGate')?.classList.remove('open');
  }

  const prevAcc = state.currentAdmin;
  const qrChanged = Boolean(prevAcc?.shopQrToken && acc.shopQrToken && prevAcc.shopQrToken !== acc.shopQrToken);
  state.currentAdmin = acc;
  localStorage.setItem('sk_desk_user', JSON.stringify(acc));
  applyDesktopRbac(acc);

  if (typeof configPatchInFlight !== 'undefined' && configPatchInFlight === 0) {
    const accSettings = acc.settings && typeof acc.settings === 'object' ? acc.settings : {};
    state.config = {
      ...(state.config || {}),
      ...accSettings,
      shopName: resolveDisplayShopName(accSettings.shopName || acc.shopName || state.config?.shopName),
      rateBwPerPage: Number(accSettings.rateBwPerPage ?? acc.rateBw ?? state.config?.rateBwPerPage ?? 2),
      rateColorPerPage: Number(accSettings.rateColorPerPage ?? acc.rateColor ?? state.config?.rateColorPerPage ?? 10),
      rateDuplexPerPage: Number(acc.rateDuplex ?? state.config?.rateDuplexPerPage ?? 1.5),
    };
    if (typeof applyConfigToControls === 'function') {
      applyConfigToControls();
    }
  }

  if (state.session) {
    state.session.mobileFeatures = acc.mobileFeatures;
    if (state.session.shop) {
      state.session.shop.mobileFeatures = acc.mobileFeatures;
      state.session.shop.shopName = resolveDisplayShopName(acc.shopName || state.config?.shopName);
    }
  }

  if (document.getElementById('profTabMobile') && typeof profFeaturePatchInFlight !== 'undefined' && profFeaturePatchInFlight === 0) {
    syncFeatureTogglesUI(
      '.prof-feature-toggle',
      'profMobilePreviewList',
      'profPreviewShopName',
      resolveDisplayShopName(acc.shopName || state.config?.shopName),
      acc.mobileFeatures
    );
  }

  if (document.getElementById('tab-profile')?.classList.contains('active')) {
    const activeEl = document.activeElement;
    const setIfIdle = (id, val) => {
      const el = document.getElementById(id);
      if (el && activeEl !== el && val !== undefined) el.value = val;
    };
    setIfIdle('profShopName', resolveDisplayShopName(acc.shopName));
    setIfIdle('profQrTagline', state.config?.qrTagline || '');
    setIfIdle('profRateBw', Number(acc.rateBw ?? 2));
    setIfIdle('profRateColor', Number(acc.rateColor ?? 10));
    state.ownLogoDraft = acc.shopLogo || '';
    renderLogoInto(document.getElementById('profLogoPreview'), state.ownLogoDraft);
  }

  if (reloadSession) {
    await loadSession().catch(() => {});
  }
  if (wasLocked) {
    await loadJobs().catch(() => {});
    showAppToast('Your account has been reactivated!');
  } else if (qrChanged) {
    showAppToast('Shop QR Code was updated by Head Admin.');
  }
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.authToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${state.authToken}`);
  }
  const res = await fetch(url, { cache: options.cache || 'no-store', ...options, headers });
  if ((res.status === 401 || res.status === 403) && url !== '/api/auth/login' && !url.startsWith('/api/subscription/')) {
    let errData = null;
    try { errData = await res.clone().json(); } catch {}
    if (res.status === 401 || errData?.deleted) {
      forceAccountLogout(errData?.error || 'Account session expired or removed. Please sign in.');
    } else if (errData?.expired) {
      forceAccountLogout('Account premium expired. Please sign in to renew your subscription.', { isExpired: true });
    } else if (errData?.blocked || /blocked|suspended/i.test(String(errData?.error || ''))) {
      showAccountSuspendedLock(SUSPENDED_LOCK_MSG);
    }
  }
  return res;
}

function clearWorkspaceToolsAndQueue() {
  state.jobs = [];
  state.idFrontImg = null;
  state.idBackImg = null;
  state.passImg = null;
  state.pdfImages = [];
  if (typeof deskCrop !== 'undefined') {
    deskCrop.img = null;
  }
  ['idFrontInput', 'idBackInput', 'passPhotoInput', 'pdfImagesInput', 'localQuickUpload'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const pdfCountEl = document.getElementById('pdfImageCount');
  if (pdfCountEl) pdfCountEl.textContent = '0';
  const pdfListEl = document.getElementById('pdfPreviewList');
  if (pdfListEl) {
    pdfListEl.innerHTML = '<div class="empty-state">Select images on the left to preview and convert to A4 PDF.</div>';
  }
  if (typeof renderQueue === 'function') renderQueue();
  if (typeof renderIdCardCanvas === 'function') renderIdCardCanvas();
  if (typeof renderPassportCanvas === 'function') renderPassportCanvas();
}

function renderLogoInto(containerEl, logoDataUrl) {
  if (!containerEl) return;
  if (logoDataUrl && /^data:image\//i.test(logoDataUrl)) {
    containerEl.innerHTML = `<img src="${logoDataUrl}" alt="Shop Logo" style="width:100%;height:100%;object-fit:contain;display:block;" />`;
  } else {
    containerEl.innerHTML = STUDYKART_LOGO_SVG;
  }
}

async function compressLogoToBase64(file) {
  const img = await loadImageFile(file);
  const maxDim = 220;
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(32, Math.round(img.width * scale));
  canvas.height = Math.max(32, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  for (const quality of [0.82, 0.65, 0.5, 0.35]) {
    const dataUrl = canvas.toDataURL('image/webp', quality);
    const bytes = Math.floor(((dataUrl.split(',')[1] || '').length * 3) / 4);
    if (bytes <= 48 * 1024) return dataUrl;
  }
  return canvas.toDataURL('image/jpeg', 0.45);
}

function applyShopIdentityUI(account) {
  const shopName = resolveDisplayShopName(account?.shopName || state.config.shopName);
  const logo = account?.shopLogo || state.session?.shop?.shopLogo || '';
  const topTitle = document.getElementById('topbarShopTitle');
  const topSub = document.getElementById('topbarBrandSub');
  if (topTitle) topTitle.textContent = shopName;
  if (topSub) topSub.textContent = STUDYKART_BRAND_NAME;
  renderLogoInto(document.getElementById('topbarLogoSlot'), logo);

  const profTitle = document.getElementById('profModalTitle');
  const profSub = document.getElementById('profModalSub');
  if (profTitle) profTitle.textContent = shopName;
  if (profSub) profSub.textContent = STUDYKART_BRAND_NAME;
  renderLogoInto(document.getElementById('profHeaderLogoSlot'), logo);
}

// --- Closed-Access Desktop Login Gate & RBAC ---
function applyDesktopRbac(account) {
  state.currentAdmin = account;
  const isHeadAdmin = account?.role === 'head_admin';

  // Strict RBAC isolation: Standard Users & Operators NEVER see Admin Accounts or Supabase/Database sections
  document.querySelectorAll('[data-prof-row]').forEach((row) => {
    const t = row.dataset.profRow;
    if (!isHeadAdmin && (t === 'accounts' || t === 'logs')) {
      row.style.display = 'none';
      row.classList.remove('active');
    } else {
      row.style.display = '';
    }
  });

  const workspaceRow = document.querySelector('[data-prof-row="workspace"]');
  if (workspaceRow) {
    const titleEl = workspaceRow.querySelector('.prof-row-title');
    const subEl = workspaceRow.querySelector('.prof-row-sub');
    if (isHeadAdmin) {
      if (titleEl) titleEl.textContent = '6. Support, Broadcasts & Executive Controls';
      if (subEl) subEl.textContent = 'Jump directly to Executive Dashboard, Support Inbox, Broadcasts or Shortcuts';
    } else {
      if (titleEl) titleEl.textContent = '6. Support Desk & Shortcuts';
      if (subEl) subEl.textContent = 'Open Support Desk or view Keyboard Shortcuts';
    }
  }

  if (!isHeadAdmin) {
    const activeRow = document.querySelector('.prof-row-item.active');
    if (activeRow && ['accounts', 'logs'].includes(activeRow.dataset.profRow)) {
      closeProfileSubpage();
    }
  }

  const pushBtn = document.getElementById('btnPushGlobalUpdate');
  if (pushBtn) pushBtn.style.display = isHeadAdmin ? 'inline-flex' : 'none';

  document.querySelectorAll('.admin-only-nav').forEach((el) => {
    el.style.display = isHeadAdmin ? '' : 'none';
  });

  const topSupBtn = document.getElementById('btnTopbarSupport');
  if (topSupBtn) {
    topSupBtn.style.display = isHeadAdmin ? 'none' : '';
    topSupBtn.textContent = 'Support';
    topSupBtn.dataset.route = '/support';
  }

  const profBadge = document.getElementById('profileBadgeText');
  if (profBadge && account) {
    profBadge.textContent = isHeadAdmin ? 'Head Admin' : account.username.split('@')[0];
  }
  applyShopIdentityUI(account);
  renderAppVersionPill();
}

document.getElementById('brandHomeTrigger')?.addEventListener('click', () => {
  navigateToRoute(state.currentAdmin?.role === 'head_admin' ? '/admin/dashboard' : '/');
});

function openPremiumExpiredModal(data = {}) {
  const info = data.renewalInfo || {};
  state.renewalToken = data.renewalToken || '';
  state.renewalInfo = info;

  document.getElementById('expShopName').textContent = resolveDisplayShopName(info.shopName);
  document.getElementById('expUsername').textContent = info.username || '-';
  document.getElementById('expValidUntil').textContent = info.validUntil
    ? new Date(info.validUntil).toLocaleDateString()
    : 'Expired';
  document.getElementById('expPlanSummary').textContent = `₹${Number(info.feeInr ?? 499)} / ${Number(info.renewalDays ?? 30)} days`;

  const rzpBox = document.getElementById('expRazorpaySection');
  const rzpBtn = document.getElementById('btnPaySubscriptionRzp');
  if (info.razorpayEnabled && info.razorpayKeyId) {
    rzpBox.style.display = 'block';
    rzpBtn.textContent = `Pay ₹${Number(info.feeInr ?? 499)} & Activate +${Number(info.renewalDays ?? 30)} Days (Razorpay)`;
  } else {
    rzpBox.style.display = 'none';
  }

  const contact = info.adminContact || {};
  document.getElementById('expAdminNote').textContent =
    contact.note || 'Pay via UPI or contact Head Admin below, then submit your confirmation.';
  const upiQrBox = document.getElementById('expUpiQrBox');
  const upiQrImg = document.getElementById('expUpiQrImg');
  if (upiQrBox && upiQrImg) {
    if (info.upiQrDataUrl) {
      upiQrImg.src = info.upiQrDataUrl;
      upiQrBox.style.display = 'block';
    } else {
      upiQrBox.style.display = 'none';
    }
  }
  const utrInput = document.getElementById('expUtrInput');
  if (utrInput) utrInput.value = '';
  const rows = [];
  if (contact.phone) rows.push(`<div><strong>Phone:</strong> <span class="mono">${escapeHtml(contact.phone)}</span></div>`);
  if (contact.whatsapp) rows.push(`<div><strong>WhatsApp:</strong> <span class="mono">${escapeHtml(contact.whatsapp)}</span></div>`);
  if (contact.email) rows.push(`<div><strong>Email:</strong> <span class="mono">${escapeHtml(contact.email)}</span></div>`);
  if (contact.upi) rows.push(`<div><strong>UPI ID:</strong> <span class="mono">${escapeHtml(contact.upi)}</span></div>`);
  if (!rows.length) {
    rows.push('<div style="color:#64748b;">Contact Head Admin using your Support channels to extend validity.</div>');
  }
  document.getElementById('expAdminContactRows').innerHTML = rows.join('');

  const fb = document.getElementById('expFeedbackMsg');
  if (fb) fb.style.display = 'none';
  document.getElementById('premiumExpiredModal')?.classList.add('open');
}

async function completeLoginSuccess(data) {
  state.authToken = data.token || '';
  state.renewalToken = '';
  state.renewalInfo = null;
  state.config = {
    ...(state.config || {}),
    shopName: resolveDisplayShopName(data.account?.shopName),
    defaultDuplex: false,
    autoPrint: true,
    autoDelete: true,
    paymentMode: 'off',
    theme: { ...DEFAULT_THEME },
  };
  applyThemeConfig(DEFAULT_THEME);
  localStorage.setItem('sk_auth_token', state.authToken);
  localStorage.setItem('sk_desk_user', JSON.stringify(data.account));
  clearWorkspaceToolsAndQueue();
  applyDesktopRbac(data.account);
  const errEl = document.getElementById('deskLoginErr');
  if (errEl) {
    errEl.style.display = 'none';
    errEl.textContent = '';
  }
  document.getElementById('desktopLoginGate')?.classList.remove('open');
  document.getElementById('premiumExpiredModal')?.classList.remove('open');
  reconnectEvents();
  await loadSession();
  await loadPrinters();
  await loadJobs();
  sendTerminalHeartbeat().catch(() => {});
  loadActiveBroadcasts().catch(() => {});
  navigateToRoute(data.account.role === 'head_admin' ? '/admin/dashboard' : '/');
}

document.getElementById('btnDeskLogin').addEventListener('click', async () => {
  const username = document.getElementById('deskLoginUser').value.trim();
  const password = document.getElementById('deskLoginPass').value;
  const errEl = document.getElementById('deskLoginErr');
  errEl.style.display = 'none';

  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json();
  if (res.status === 402 && data.expired && data.renewalInfo) {
    openPremiumExpiredModal(data);
    return;
  }
  if (!res.ok) {
    if (res.status === 403 && (data.blocked || /suspended|blocked/i.test(String(data.error || '')))) {
      errEl.textContent = SUSPENDED_LOCK_MSG;
      errEl.style.display = 'block';
      showAccountSuspendedLock(SUSPENDED_LOCK_MSG);
      return;
    }
    errEl.textContent = data.error || 'Invalid login credentials';
    errEl.style.display = 'block';
    return;
  }
  hideAccountSuspendedLock();
  await completeLoginSuccess(data);
});

document.getElementById('btnSuspendedRecheck')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnSuspendedRecheck');
  const sub = document.getElementById('suspendedLockSub');
  if (!state.authToken) return;
  if (btn) btn.disabled = true;
  if (sub) sub.textContent = 'Checking account status...';
  try {
    await syncLiveAccountProfile();
    if (isAccountSuspendedLocked() && sub) {
      sub.textContent = 'Account is still suspended. Please contact admin.';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('btnSuspendedSwitchAccount')?.addEventListener('click', () => {
  if (state.authToken) {
    forceAccountLogout('Please sign in with an active account.');
  } else {
    hideAccountSuspendedLock();
    document.getElementById('desktopLoginGate')?.classList.add('open');
  }
});

document.getElementById('accountSuspendedLockModal')?.addEventListener('click', (e) => {
  if (e.target.id === 'accountSuspendedLockModal') {
    e.preventDefault();
    e.stopPropagation();
  }
});

window.addEventListener(
  'keydown',
  (e) => {
    if (!isAccountSuspendedLocked()) return;
    if (e.key === 'Escape' || e.altKey || (e.ctrlKey && e.key.toLowerCase() !== 'r')) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true
);

document.getElementById('deskLoginPass').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('btnDeskLogin').click();
});

document.getElementById('btnExpBackToLogin')?.addEventListener('click', () => {
  state.renewalToken = '';
  state.renewalInfo = null;
  document.getElementById('premiumExpiredModal')?.classList.remove('open');
  document.getElementById('desktopLoginGate')?.classList.add('open');
});

document.getElementById('btnExpCheckStatus')?.addEventListener('click', async () => {
  const fb = document.getElementById('expFeedbackMsg');
  if (!state.renewalToken) return;
  const res = await fetch('/api/subscription/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ renewalToken: state.renewalToken }),
  });
  const data = await res.json();
  if (res.ok && data.active && data.token && data.account) {
    await completeLoginSuccess(data);
    showAppToast(`Subscription active! Welcome back to ${STUDYKART_BRAND_NAME}.`);
    return;
  }
  fb.style.display = 'block';
  fb.style.background = '#FEF3C7';
  fb.style.color = '#92400E';
  fb.textContent = data.error || 'Subscription is still expired. Complete payment or ask Head Admin to extend validity.';
});

document.getElementById('btnExpSubmitManualConfirm')?.addEventListener('click', async () => {
  const fb = document.getElementById('expFeedbackMsg');
  if (!state.renewalToken) return;
  const utrRef = document.getElementById('expUtrInput')?.value.trim() || '';
  const btn = document.getElementById('btnExpSubmitManualConfirm');
  btn.disabled = true;
  const res = await fetch('/api/subscription/manual-confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ renewalToken: state.renewalToken, utrRef }),
  });
  const data = await res.json();
  btn.disabled = false;
  fb.style.display = 'block';
  if (res.ok && data.ok) {
    fb.style.background = '#DCFCE7';
    fb.style.color = '#15803D';
    fb.textContent = 'Payment confirmation sent to Head Admin! Once Head Admin approves & extends your date, access unlocks automatically.';
  } else {
    fb.style.background = '#FEE2E2';
    fb.style.color = '#B91C1C';
    fb.textContent = data.error || 'Unable to submit payment confirmation.';
  }
});

document.getElementById('btnPaySubscriptionRzp')?.addEventListener('click', async () => {
  const fb = document.getElementById('expFeedbackMsg');
  const res = await fetch('/api/subscription/razorpay-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ renewalToken: state.renewalToken }),
  });
  const order = await res.json();
  if (!res.ok) {
    fb.style.display = 'block';
    fb.style.background = '#FEE2E2';
    fb.style.color = '#B91C1C';
    fb.textContent = order.error || 'Unable to start Razorpay checkout.';
    return;
  }
  if (!window.Razorpay) {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('Failed to load Razorpay Checkout script.'));
      document.head.appendChild(s);
    }).catch((err) => {
      fb.style.display = 'block';
      fb.style.background = '#FEE2E2';
      fb.style.color = '#B91C1C';
      fb.textContent = err.message;
    });
  }
  if (!window.Razorpay) return;
  const rzp = new window.Razorpay({
    key: order.keyId,
    amount: order.amountPaise,
    currency: order.currency || 'INR',
    name: resolveDisplayShopName(order.shopName),
    description: `Subscription Renewal (+${order.renewalDays || 30} days)`,
    order_id: order.orderId,
    handler: async (resp) => {
      const vRes = await fetch('/api/subscription/razorpay-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          renewalToken: state.renewalToken,
          razorpay_order_id: resp.razorpay_order_id,
          razorpay_payment_id: resp.razorpay_payment_id,
          razorpay_signature: resp.razorpay_signature,
        }),
      });
      const vData = await vRes.json();
      if (vRes.ok && vData.verified) {
        await completeLoginSuccess(vData);
        showAppToast(`Payment verified! Subscription extended by +${vData.addedDays || 30} days.`);
      } else {
        fb.style.display = 'block';
        fb.style.background = '#FEE2E2';
        fb.style.color = '#B91C1C';
        fb.textContent = vData.error || 'Payment verification failed.';
      }
    },
  });
  rzp.open();
});

document.getElementById('btnDeskLogout').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
  localStorage.removeItem('sk_desk_user');
  localStorage.removeItem('sk_auth_token');
  sessionStorage.removeItem('sk_desk_user');
  sessionStorage.removeItem('sk_auth_token');
  state.currentAdmin = null;
  state.authToken = '';
  state.config = {
    setupCompleted: true,
    shopName: STUDYKART_BRAND_NAME,
    defaultDuplex: false,
    autoPrint: true,
    autoDelete: true,
    paymentMode: 'off',
    theme: { ...DEFAULT_THEME },
  };
  applyThemeConfig(DEFAULT_THEME);
  applyConfigToControls();
  clearWorkspaceToolsAndQueue();
  reconnectEvents();
  document.getElementById('deskLoginPass').value = '';
  document.getElementById('desktopLoginGate').classList.add('open');
  navigateToRoute('/');
});

// --- Tab & Full-Screen Route Navigation ---
function showDashboardTab(tabName) {
  document.querySelectorAll('.nav-tabs .tab-btn[data-tab], .nav-tabs .tab-btn[data-route]').forEach((b) => {
    const matchesTab = b.dataset.tab === tabName;
    const matchesRoute =
      (tabName === 'admin-dashboard' && b.dataset.route === '/admin/dashboard') ||
      (tabName === 'support' && b.dataset.route === '/support') ||
      (tabName === 'broadcast' && b.dataset.route === '/admin/broadcast') ||
      (tabName === 'admin-support' && b.dataset.route === '/admin/support');
    b.classList.toggle('active', Boolean(matchesTab || matchesRoute));
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
}

function navigateToRoute(targetPath, { replace = false } = {}) {
  try {
    if (window.location.pathname !== targetPath) {
      if (replace) window.history.replaceState({}, '', targetPath);
      else window.history.pushState({}, '', targetPath);
    }
  } catch {
    // Ignore history push errors on file:// fallback
  }
  handleRoute(targetPath);
}

function handleRoute(pathOverride) {
  const pathname = pathOverride || window.location.pathname || '/';
  if (pathname === '/profile') {
    openProfileView();
    return;
  }
  if (pathname === '/admin/dashboard') {
    if (state.currentAdmin?.role === 'head_admin') {
      openAdminDashboardView();
      return;
    }
    navigateToRoute('/', { replace: true });
    return;
  }
  if (pathname === '/support') {
    openUserSupportView();
    return;
  }
  if (pathname === '/admin/broadcast') {
    if (state.currentAdmin?.role === 'head_admin') {
      openBroadcastAdminView();
      return;
    }
    navigateToRoute('/', { replace: true });
    return;
  }
  const adminSupMatch = pathname.match(/^\/admin\/support(?:\/([^/]+))?$/);
  if (adminSupMatch) {
    if (state.currentAdmin?.role === 'head_admin') {
      openAdminSupportInboxView(adminSupMatch[1] ? decodeURIComponent(adminSupMatch[1]) : null);
      return;
    }
    navigateToRoute('/', { replace: true });
    return;
  }
  const userMatch = pathname.match(/^\/admin\/users\/([^/]+)$/);
  if (userMatch) {
    if (state.currentAdmin?.role === 'head_admin') {
      openAdminUserDetailView(decodeURIComponent(userMatch[1]));
      return;
    }
    navigateToRoute('/profile', { replace: true });
    return;
  }
  showDashboardTab('counter');
}

window.addEventListener('popstate', () => handleRoute());

document.querySelectorAll('.nav-tabs .tab-btn[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    try {
      if (window.location.pathname !== '/') window.history.pushState({}, '', '/');
    } catch {}
    showDashboardTab(btn.dataset.tab);
  });
});

document.querySelectorAll('.nav-tabs .tab-btn[data-route]').forEach((btn) => {
  btn.addEventListener('click', () => navigateToRoute(btn.dataset.route));
});

document.querySelectorAll('[data-nav-home]').forEach((btn) => {
  btn.addEventListener('click', () => navigateToRoute('/'));
});

// --- Helpers ---
function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function sendBlobToQueue(blob, filename, colorMode = 'bw', paperSize = 'A4', copies = 1, extraFields = {}) {
  const form = new FormData();
  form.append('file', blob, filename);
  form.append('colorMode', colorMode);
  form.append('copies', String(Math.max(1, parseInt(copies, 10) || 1)));
  form.append('paperSize', paperSize);
  form.append('customerName', 'Counter Studio Tool');
  Object.entries(extraFields || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) form.append(k, String(v));
  });

  const res = await apiFetch('/api/upload/local', { method: 'POST', body: form });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(err.error || 'Failed to add to print queue');
    return;
  }
  document.querySelector('[data-tab="counter"]').click();
}

// --- Config & Setup Wizard ---
function findConnectedPhysicalPrinter(printers = [], preferredMode = 'usb') {
  const list = Array.isArray(printers) ? printers : [];
  const preferred = list.find((p) => p.kind === preferredMode && p.online !== false);
  if (preferred) return preferred;
  const anyOnlinePhysical = list.find((p) => (p.kind === 'usb' || p.kind === 'lan') && p.online !== false);
  if (anyOnlinePhysical) return anyOnlinePhysical;
  return list.find((p) => p.kind === 'usb' || p.kind === 'lan') || null;
}

function updateStatusPill() {
  const pillWrap = document.getElementById('printerStatusPill');
  const pill = document.getElementById('printerModePill');
  const summaryEl = document.getElementById('profPrinterStatusSummary');
  const networkOffline =
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    state.sseHealthy === false ||
    state.printersFetchFailed === true;

  const activeName = state.config.bwPrinter || state.config.colorPrinter || '';
  let printerObj = state.printers.find((p) => p.name === activeName);
  if (!printerObj) {
    printerObj = findConnectedPhysicalPrinter(state.printers, state.config.connectionMode);
  }
  const modeLabel = (printerObj?.kind === 'lan' || state.config.connectionMode === 'lan') ? 'LAN' : 'USB';
  const isCloudWeb = Boolean(state.cloudMode);
  const recentPrintError = !isCloudWeb && (state.jobs || []).some((j) => j.status === 'error' && /printer|offline/i.test(String(j.errorMessage || '')));
  const isConnected = !networkOffline && (isCloudWeb || (Boolean(printerObj && printerObj.online !== false) && !recentPrintError));

  if (pillWrap) {
    pillWrap.classList.toggle('disconnected', !isConnected);
    pillWrap.title = networkOffline
      ? 'Network or local server connection error'
      : isCloudWeb
      ? 'Cloud Web Session Online (use Browser / Mobile Print Dialog)'
      : recentPrintError
      ? 'Printer not connected or failed to print (Offline / Error)'
      : isConnected
      ? `${printerObj.displayName || printerObj.name} (${modeLabel}) Online`
      : printerObj
      ? `${printerObj.displayName || printerObj.name}: ${printerObj.hardwareStatus || 'Offline'}`
      : 'No physical USB/LAN printer connected (Offline)';
  }
  if (pill) {
    pill.textContent = networkOffline
      ? 'Offline'
      : isCloudWeb
      ? 'Online'
      : recentPrintError
      ? 'Offline • Error'
      : isConnected
      ? 'Online'
      : printerObj?.hardwareStatus && printerObj.hardwareStatus !== 'Online'
      ? `Offline • ${printerObj.hardwareStatus}`
      : 'Offline';
  }
  if (summaryEl) {
    if (networkOffline) {
      summaryEl.textContent = 'Network or local server connection error';
      summaryEl.style.color = '#b91c1c';
    } else if (isCloudWeb) {
      summaryEl.textContent = 'Cloud Web Session Online • Prints open in browser/mobile print dialog';
      summaryEl.style.color = '#15803d';
    } else if (isConnected) {
      const autoLabel = state.config.autoPrint ? 'Auto-Print ON' : 'Manual';
      summaryEl.textContent = `Connected (${modeLabel}) • ${printerObj.displayName || activeName || printerObj.name} • ${autoLabel}`;
      summaryEl.style.color = '#15803d';
    } else if (printerObj) {
      summaryEl.textContent = `${printerObj.hardwareStatus || 'Offline'} • ${printerObj.displayName || activeName || printerObj.name}`;
      summaryEl.style.color = '#b91c1c';
    } else {
      summaryEl.textContent = 'No physical USB/LAN printer detected — connect USB/LAN printer or pick below';
      summaryEl.style.color = '#b45309';
    }
  }

  const statPay = document.getElementById('statPaymentMode');
  if (state.config.paymentMode === 'razorpay') {
    if (statPay) statPay.textContent = 'Razorpay Auto';
  } else if (state.config.paymentMode === 'upi') {
    if (statPay) statPay.textContent = 'Direct UPI QR';
  } else {
    if (statPay) statPay.textContent = 'Off (Free)';
  }
}

function applyConfigToControls() {
  document.getElementById('connectionModeSelect').value = state.config.connectionMode || 'usb';
  document.getElementById('defaultDuplexToggle').checked = state.config.defaultDuplex === true;
  document.getElementById('requireLoginToggle').checked = Boolean(state.config.requireAccountLogin);
  document.getElementById('autoPrintToggle').checked = Boolean(state.config.autoPrint);
  document.getElementById('autoDeleteToggle').checked = Boolean(state.config.autoDelete);
  document.getElementById('bwPrinterSelect').value = state.config.bwPrinter || '';
  document.getElementById('colorPrinterSelect').value = state.config.colorPrinter || '';
  if (state.config?.theme) applyThemeConfig(state.config.theme);
  renderAppVersionPill(state.config?.appVersion);
  updateStatusPill();
}

let configPatchSeq = 0;
let configPatchInFlight = 0;

async function persistConfig(updates) {
  const prevConfig = state.config ? { ...state.config } : {};
  const mergedTheme =
    updates?.theme && typeof updates.theme === 'object'
      ? { ...(state.config?.theme || {}), ...updates.theme }
      : state.config?.theme;
  state.config = { ...(state.config || {}), ...(updates || {}), ...(mergedTheme ? { theme: mergedTheme } : {}) };
  const seq = ++configPatchSeq;
  configPatchInFlight += 1;
  try {
    let saved;
    if (state.authToken) {
      const res = await apiFetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (seq === configPatchSeq) {
          state.config = prevConfig;
          applyConfigToControls();
        }
        showAppToast(data.error || 'Could not save setting.', true);
        return;
      }
      saved = data.config;
      if (data.account) {
        state.currentAdmin = data.account;
        localStorage.setItem('sk_desk_user', JSON.stringify(data.account));
      }
    } else if (window.electronAPI?.saveConfig) {
      saved = await window.electronAPI.saveConfig(updates);
    } else {
      const res = await apiFetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (seq === configPatchSeq) {
          state.config = prevConfig;
          applyConfigToControls();
        }
        showAppToast(data.error || 'Could not save setting.', true);
        return;
      }
      saved = data.config;
    }
    if (saved && seq === configPatchSeq) {
      state.config = saved;
      applyConfigToControls();
    }
  } catch (err) {
    if (seq === configPatchSeq) {
      state.config = prevConfig;
      applyConfigToControls();
    }
    showAppToast(err?.message || 'Could not save setting.', true);
  } finally {
    configPatchInFlight = Math.max(0, configPatchInFlight - 1);
  }
}

function openSetupModal() {
  state.wizardMode = state.config.connectionMode || 'usb';
  document.getElementById('optModeUsb').classList.toggle('selected', state.wizardMode === 'usb');
  document.getElementById('optModeLan').classList.toggle('selected', state.wizardMode === 'lan');
  document.getElementById('wizardAutoPrintCheck').checked = Boolean(state.config.autoPrint);
  populateWizardPrinterDropdown();
  document.getElementById('setupModal').classList.add('open');
}

function populateWizardPrinterDropdown() {
  const sel = document.getElementById('wizardPrinterSelect');
  sel.innerHTML = '';

  const matching = state.printers.filter((p) => p.kind === state.wizardMode);
  const others = state.printers.filter((p) => p.kind !== state.wizardMode);
  const ordered = [...matching, ...others];

  if (!ordered.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'System Print Dialog (No printer detected yet)';
    sel.appendChild(opt);
    return;
  }

  ordered.forEach((p) => {
    const opt = document.createElement('option');
    opt.value = p.name;
    const tag = p.portName ? `[${p.portName}]` : `[${p.kind.toUpperCase()}]`;
    opt.textContent = `${p.displayName} ${tag}`;
    sel.appendChild(opt);
  });

  const preferred =
    state.config.bwPrinter ||
    matching[0]?.name ||
    ordered.find((p) => p.kind !== 'virtual')?.name ||
    ordered[0]?.name ||
    '';
  sel.value = preferred;
}

document.getElementById('optModeUsb').addEventListener('click', () => {
  state.wizardMode = 'usb';
  document.getElementById('optModeUsb').classList.add('selected');
  document.getElementById('optModeLan').classList.remove('selected');
  populateWizardPrinterDropdown();
});

document.getElementById('optModeLan').addEventListener('click', () => {
  state.wizardMode = 'lan';
  document.getElementById('optModeLan').classList.add('selected');
  document.getElementById('optModeUsb').classList.remove('selected');
  populateWizardPrinterDropdown();
});

function closeProfileSubpage() {
  const viewProfile = document.getElementById('tab-profile');
  if (viewProfile) viewProfile.classList.remove('prof-subpage-open');
  document.querySelectorAll('.prof-row-item').forEach((r) => r.classList.remove('active'));
}

function openProfileSubpage(tab) {
  const isHeadAdmin = state.currentAdmin?.role === 'head_admin';
  if (!isHeadAdmin && (tab === 'accounts' || tab === 'logs')) return;
  const viewProfile = document.getElementById('tab-profile');
  const rowItem = document.querySelector(`.prof-row-item[data-prof-row="${tab}"]`);
  if (!rowItem) return;
  document.querySelectorAll('.prof-row-item').forEach((r) => r.classList.remove('active'));
  rowItem.classList.add('active');
  if (viewProfile) viewProfile.classList.add('prof-subpage-open');
  const titleEl = document.getElementById('profSubpageTitle');
  const subEl = document.getElementById('profSubpageSub');
  if (titleEl) titleEl.textContent = rowItem.querySelector('.prof-row-title')?.textContent?.trim() || 'Profile Section';
  if (subEl) subEl.textContent = rowItem.querySelector('.prof-row-sub')?.textContent?.trim() || '';
  if (viewProfile) viewProfile.scrollTop = 0;
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (tab === 'accounts') loadAccounts();
  if (tab === 'logs') loadAuditLogs();
  if (tab === 'version') renderAppVersionPill();
}

document.getElementById('btnProfBackToHub')?.addEventListener('click', () => {
  closeProfileSubpage();
});

document.getElementById('btnSubpageSave')?.addEventListener('click', () => {
  document.getElementById('btnSaveProfile')?.click();
});

document.querySelectorAll('[data-prof-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.profTab;
    openProfileSubpage(tab);
  });
});

document.querySelectorAll('[data-prof-nav]').forEach((btn) => {
  btn.addEventListener('click', () => navigateToRoute(btn.dataset.profNav));
});

async function loadAccounts() {
  const res = await apiFetch('/api/admin/accounts');
  if (!res.ok) return;
  const data = await res.json();
  const tbody = document.getElementById('accountsTableBody');
  tbody.innerHTML = '';
  (data.accounts || []).forEach((acc) => {
    const tr = document.createElement('tr');
    tr.className = 'clickable-row';
    const badgeClass =
      acc.status === 'active' ? 'tag-printed' : acc.status === 'suspended' ? 'tag-warning' : 'tag-rejected';
    tr.innerHTML = `
      <td><strong>${escapeHtml(acc.username)}</strong>${acc.protected ? ' <span class="tag tag-color">LOCKED</span>' : ''}</td>
      <td>${escapeHtml(resolveDisplayShopName(acc.shopName))} <span style="color:#64748b;font-size:11px;">(${STUDYKART_BRAND_NAME})</span></td>
      <td>${escapeHtml(acc.role)}</td>
      <td><span class="tag ${badgeClass}">${escapeHtml(acc.status)}</span></td>
      <td class="mono">${new Date(acc.validUntil).toLocaleDateString()}</td>
      <td class="mono">&#8377;${Number(acc.rateBw ?? 2)} / &#8377;${Number(acc.rateColor ?? 10)}</td>
      <td>
        ${
          acc.protected
            ? '<span class="tag tag-printed">Immutable Super Admin</span>'
            : `<div style="display:flex; gap:6px;">
                 <button type="button" class="btn btn-sm" data-acc-ext30="${escapeHtml(acc.id)}">+30d</button>
                 <button type="button" class="btn btn-sm btn-primary" data-manage-id="${escapeHtml(acc.id)}">Manage</button>
               </div>`
        }
      </td>
    `;
    if (!acc.protected) {
      tr.querySelector('[data-acc-ext30]')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        await apiFetch(`/api/admin/accounts/${encodeURIComponent(acc.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addDays: 30, status: 'active' }),
        });
        showAppToast(`Extended ${acc.shopName || acc.username} by +30 days.`);
        loadAccounts();
      });
      tr.addEventListener('click', (e) => {
        if (e.target.closest('button[data-acc-ext30]')) return;
        navigateToRoute(`/admin/users/${encodeURIComponent(acc.id)}`);
      });
    }
    tbody.appendChild(tr);
  });
}

async function loadAuditLogs() {
  const res = await apiFetch('/api/admin/logs');
  if (!res.ok) return;
  const data = await res.json();
  const tbody = document.getElementById('logsTableBody');
  tbody.innerHTML = '';
  (data.logs || []).forEach((log) => {
    const tr = document.createElement('tr');
    const stClass = log.status === 'printed' ? 'tag-printed' : log.status === 'error' ? 'tag-rejected' : '';
    tr.innerHTML = `
      <td class="mono">${escapeHtml(log.id)}</td>
      <td>${escapeHtml(log.accountUsername || 'walk-in')}</td>
      <td>${escapeHtml(log.originalName)}</td>
      <td>&#8377;${escapeHtml(log.amountInr || 0)}</td>
      <td><span class="tag ${stClass}">${escapeHtml(log.status)}${log.errorMessage ? ': ' + escapeHtml(log.errorMessage) : ''}</span></td>
      <td class="mono">${log.purgedAt ? new Date(log.purgedAt).toLocaleTimeString() : '-'}</td>
    `;
    tbody.appendChild(tr);
  });
}

document.getElementById('newAccLogoInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) {
    state.newAccLogoDraft = '';
    renderLogoInto(document.getElementById('newAccLogoPreview'), '');
    return;
  }
  state.newAccLogoDraft = await compressLogoToBase64(file);
  renderLogoInto(document.getElementById('newAccLogoPreview'), state.newAccLogoDraft);
});

document.getElementById('btnCreateAccount').addEventListener('click', async () => {
  const username = document.getElementById('newAccUser').value.trim();
  const password = document.getElementById('newAccPass').value;
  const role = document.getElementById('newAccRole').value;
  const shopName = document.getElementById('newAccShop').value.trim();
  if (!shopName) {
    alert('Shop Name is required when creating a shop account.');
    document.getElementById('newAccShop').focus();
    return;
  }
  const validDays = Number(document.getElementById('newAccDays').value) || 30;
  const planFeeInr = Number(document.getElementById('newAccPlanFee')?.value || 0);
  const paidAmountInr = Number(document.getElementById('newAccPaidAmount')?.value || 0);
  const rateBw = Number(document.getElementById('newAccRateBw').value ?? 2);
  const rateColor = Number(document.getElementById('newAccRateColor').value ?? 10);
  const creditsInr = Number(document.getElementById('newAccCredits').value) || 0;
  const res = await apiFetch('/api/admin/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      role,
      shopName,
      brandName: STUDYKART_BRAND_NAME,
      shopLogo: state.newAccLogoDraft || '',
      rateBw,
      rateColor,
      validDays,
      planFeeInr,
      paidAmountInr,
      creditsInr,
    }),
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to create user');
  document.getElementById('newAccUser').value = '';
  document.getElementById('newAccPass').value = '';
  document.getElementById('newAccShop').value = '';
  document.getElementById('newAccLogoInput').value = '';
  state.newAccLogoDraft = '';
  renderLogoInto(document.getElementById('newAccLogoPreview'), '');
  loadAccounts();
});

document.getElementById('btnRefreshLogs').addEventListener('click', loadAuditLogs);

document.getElementById('btnPushGlobalUpdate').addEventListener('click', async () => {
  const payload = {
    shopName: resolveDisplayShopName(document.getElementById('profShopName').value.trim() || state.config.shopName),
    qrTagline: document.getElementById('profQrTagline').value.trim() || state.config.qrTagline,
    rateBwPerPage: Number(document.getElementById('profRateBw').value) || 0,
    rateColorPerPage: Number(document.getElementById('profRateColor').value) || 0,
    rateSpecialSheet: Number(document.getElementById('profRateSpecial').value) || 0,
    ratePassport6: Number(document.getElementById('profRatePass6').value) || 0,
    ratePassport8: Number(document.getElementById('profRatePass8').value) || 0,
    ratePassport12: Number(document.getElementById('profRatePass12').value) || 0,
    defaultDuplex: document.getElementById('defaultDuplexToggle').checked,
    requireAccountLogin: document.getElementById('requireLoginToggle').checked,
    updatedBy: state.currentAdmin?.username || 'head_admin',
  };
  const res = await apiFetch('/api/admin/push-update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Push failed');
  state.config = { ...state.config, ...data.config };
  applyConfigToControls();
  alert(
    data.sync?.pushed
      ? `Global update v${data.sync.version} pushed to Supabase & all terminals!`
      : 'Updated locally & broadcast to connected portals.'
  );
});

document.getElementById('btnTestSupabase').addEventListener('click', async () => {
  const out = document.getElementById('supaTestResult');
  out.style.display = 'block';
  out.style.background = '#f1f5f9';
  out.style.color = '#0f172a';
  out.textContent = 'Testing Supabase connection...';

  const supaUrlInput = document.getElementById('profSupaUrl').value.trim();
  const supaKeyInput = document.getElementById('profSupaKey').value.trim();
  if (supaUrlInput || supaKeyInput) {
    const patch = {};
    if (supaUrlInput) patch.supabaseUrl = supaUrlInput;
    if (supaKeyInput) patch.supabaseServiceKey = supaKeyInput;
    await persistConfig(patch);
  }

  const res = await apiFetch('/api/admin/test-supabase', { method: 'POST' });
  const data = await res.json();
  if (data.ok) {
    out.style.background = '#dcfce7';
    out.style.color = '#15803d';
    out.textContent = data.message || 'Connected to Supabase!';
  } else {
    out.style.background = '#fee2e2';
    out.style.color = '#b91c1c';
    out.textContent = data.error || 'Supabase connection failed.';
  }
});

document.getElementById('btnPullGlobalUpdate').addEventListener('click', async () => {
  const res = await apiFetch('/api/admin/pull-update', { method: 'POST' });
  const data = await res.json();
  if (data.updated && data.config) {
    state.config = { ...state.config, ...data.config };
    applyConfigToControls();
    alert(`Synced global update v${data.version} from Head Admin!`);
  } else {
    alert('No remote update found (or Supabase not configured).');
  }
});

document.getElementById('btnCancelSetup').addEventListener('click', () => {
  document.getElementById('setupModal').classList.remove('open');
});

document.getElementById('btnSaveSetup').addEventListener('click', async () => {
  const chosenPrinter = document.getElementById('wizardPrinterSelect').value;
  const autoPrint = document.getElementById('wizardAutoPrintCheck').checked;
  await persistConfig({
    setupCompleted: true,
    connectionMode: state.wizardMode,
    autoPrint,
    bwPrinter: chosenPrinter,
    colorPrinter: chosenPrinter,
  });
  document.getElementById('setupModal').classList.remove('open');
});

// --- Admin Profile, Pricing & Payment Settings ---
function togglePaymentFields(mode) {
  document.getElementById('razorpayFields').style.display = mode === 'razorpay' ? 'block' : 'none';
  document.getElementById('upiFields').style.display = mode === 'upi' ? 'block' : 'none';
}

document.getElementById('profPaymentMode').addEventListener('change', (e) => {
  togglePaymentFields(e.target.value);
});

document.getElementById('profRzpKeyId').addEventListener('input', (e) => {
  if (e.target.value.trim().startsWith('rzp_')) {
    document.getElementById('profPaymentMode').value = 'razorpay';
    togglePaymentFields('razorpay');
  }
});

document.getElementById('profShopLogoInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  state.ownLogoDraft = await compressLogoToBase64(file);
  renderLogoInto(document.getElementById('profLogoPreview'), state.ownLogoDraft);
});

document.getElementById('btnClearOwnLogo').addEventListener('click', () => {
  state.ownLogoDraft = '';
  document.getElementById('profShopLogoInput').value = '';
  renderLogoInto(document.getElementById('profLogoPreview'), '');
});

async function refreshSupabaseStatusChip() {
  if (state.currentAdmin?.role !== 'head_admin') return;
  const chip = document.getElementById('supaEnvStatusChip');
  if (!chip) return;
  const res = await apiFetch('/api/admin/supabase-status');
  if (!res.ok) return;
  const data = await res.json();
  chip.textContent = data.label || 'Supabase: Auto-Configured (Local Env)';
  const manualBox = document.getElementById('supaManualFields');
  if (manualBox) {
    manualBox.style.opacity = data.fromEnv ? '0.65' : '1';
  }
}

let profileViewSeq = 0;

async function openProfileView() {
  const viewSeq = ++profileViewSeq;
  closeProfileSubpage();
  showDashboardTab('profile');
  if (state.authToken) {
    const profRes = await apiFetch('/api/profile');
    if (viewSeq !== profileViewSeq) return;
    if (profRes.ok) {
      const profData = await profRes.json();
      if (viewSeq !== profileViewSeq) return;
      if (profData.account) {
        state.currentAdmin = profData.account;
        localStorage.setItem('sk_desk_user', JSON.stringify(profData.account));
        applyDesktopRbac(profData.account);
      }
    }
  } else if (window.electronAPI?.getConfig && configPatchInFlight === 0) {
    state.config = await window.electronAPI.getConfig();
    if (viewSeq !== profileViewSeq) return;
  }
  await loadSession();
  if (viewSeq !== profileViewSeq) return;
  const activeShopName = resolveDisplayShopName(state.currentAdmin?.shopName || state.config.shopName);
  state.ownLogoDraft = state.currentAdmin?.shopLogo || '';
  document.getElementById('profShopName').value = activeShopName;
  document.getElementById('profQrTagline').value =
    state.config.qrTagline || 'Scan & Print Instantly • Fast, Private & Auto-Deleted';
  renderLogoInto(document.getElementById('profLogoPreview'), state.ownLogoDraft);
  document.getElementById('profRateBw').value = state.currentAdmin?.rateBw ?? state.config.rateBwPerPage ?? 2;
  document.getElementById('profRateColor').value = state.currentAdmin?.rateColor ?? state.config.rateColorPerPage ?? 10;
  document.getElementById('profRateSpecial').value = state.config.rateSpecialSheet ?? 20;
  document.getElementById('profRatePass6').value = state.config.ratePassport6 ?? 30;
  document.getElementById('profRatePass8').value = state.config.ratePassport8 ?? 40;
  document.getElementById('profRatePass12').value = state.config.ratePassport12 ?? 50;
  document.getElementById('profPaymentMode').value = state.config.paymentMode || 'off';
  document.getElementById('profRzpKeyId').value = state.config.razorpayKeyId || '';
  const rzpSecretInput = document.getElementById('profRzpKeySecret');
  const rzpSecretStatus = document.getElementById('profRzpSecretStatus');
  if (rzpSecretInput) {
    rzpSecretInput.value = state.config.razorpayKeySecret || '';
    rzpSecretInput.placeholder = state.config.hasRazorpaySecret
      ? '•••••••••••••••• (Saved — leave blank to keep)'
      : 'Paste Razorpay Key Secret';
  }
  if (rzpSecretStatus) {
    if (state.config.hasRazorpaySecret) {
      rzpSecretStatus.textContent = 'Secret key is saved (leave blank to keep existing secret, or paste a new one to update).';
      rzpSecretStatus.style.color = '#15803d';
    } else {
      rzpSecretStatus.textContent = 'Required to activate Razorpay payment gate.';
      rzpSecretStatus.style.color = '#64748b';
    }
  }
  document.getElementById('profUpiId').value = state.config.upiId || '';
  document.getElementById('profSupaUrl').value = '';
  document.getElementById('profSupaKey').value = '';
  togglePaymentFields(document.getElementById('profPaymentMode').value);
  if (profFeaturePatchInFlight === 0) {
    const activeFlags = state.currentAdmin?.mobileFeatures || state.session?.mobileFeatures || {};
    syncFeatureTogglesUI('.prof-feature-toggle', 'profMobilePreviewList', 'profPreviewShopName', activeShopName, activeFlags);
  }
  if (state.currentAdmin?.role === 'head_admin') {
    refreshSupabaseStatusChip();
    loadAccounts();
    if (document.getElementById('subAdminFee')) document.getElementById('subAdminFee').value = state.config.subscriptionMonthlyFeeInr ?? 499;
    if (document.getElementById('subAdminDays')) document.getElementById('subAdminDays').value = state.config.subscriptionRenewalDays ?? 30;
    if (document.getElementById('subAdminPhone')) document.getElementById('subAdminPhone').value = state.config.adminSupportPhone || '';
    if (document.getElementById('subAdminWhatsapp')) document.getElementById('subAdminWhatsapp').value = state.config.adminSupportWhatsapp || '';
    if (document.getElementById('subAdminEmail')) document.getElementById('subAdminEmail').value = state.config.adminSupportEmail || '';
    if (document.getElementById('subAdminUpi')) document.getElementById('subAdminUpi').value = state.config.adminSupportUpi || '';
    if (document.getElementById('subAdminNote')) document.getElementById('subAdminNote').value = state.config.adminRenewalNote || '';
    if (document.getElementById('subRzpEnabled')) document.getElementById('subRzpEnabled').checked = Boolean(state.config.subscriptionRazorpayEnabled);
    if (document.getElementById('subRzpKeyId')) document.getElementById('subRzpKeyId').value = state.config.subscriptionRazorpayKeyId || '';
    if (document.getElementById('subRzpKeySecret')) document.getElementById('subRzpKeySecret').value = '';
  }
}

document.getElementById('btnSaveSubAdminSettings')?.addEventListener('click', async () => {
  const patch = {
    subscriptionMonthlyFeeInr: Math.max(0, Number(document.getElementById('subAdminFee')?.value || 499)),
    subscriptionRenewalDays: Math.max(1, parseInt(document.getElementById('subAdminDays')?.value || 30, 10)),
    adminSupportPhone: document.getElementById('subAdminPhone')?.value.trim() || '',
    adminSupportWhatsapp: document.getElementById('subAdminWhatsapp')?.value.trim() || '',
    adminSupportEmail: document.getElementById('subAdminEmail')?.value.trim() || '',
    adminSupportUpi: document.getElementById('subAdminUpi')?.value.trim() || '',
    adminRenewalNote: document.getElementById('subAdminNote')?.value.trim() || '',
    subscriptionRazorpayEnabled: Boolean(document.getElementById('subRzpEnabled')?.checked),
    subscriptionRazorpayKeyId: document.getElementById('subRzpKeyId')?.value.trim() || '',
  };
  const secretVal = document.getElementById('subRzpKeySecret')?.value.trim();
  if (secretVal) patch.subscriptionRazorpayKeySecret = secretVal;
  await persistConfig(patch);
  showAppToast('Subscription renewal & Head Admin contact settings saved.');
});

const FEATURE_LABELS = [
  ['id_card_a4', 'ID Card A4 Layout'],
  ['passport_photo', 'Passport Photo Maker'],
  ['image_to_pdf', 'Image to PDF'],
  ['smart_doc_enhancer', 'Magic B&W Enhancer'],
  ['multi_page_nup', 'Multi-Page N-up Saver'],
  ['custom_passport_count', 'Custom Passport Count (Admin)'],
  ['invoice_download', 'View & Download Invoice'],
];

let profFeaturePatchSeq = 0;
let profFeaturePatchInFlight = 0;
let adminFeaturePatchSeq = 0;
let adminFeaturePatchInFlight = 0;
let adminUserDetailSeq = 0;

function isFeatureEnabledFlag(flags, key) {
  if (key === 'custom_passport_count') return flags?.[key] === true;
  return flags?.[key] !== false;
}

function syncDesktopPassportCustomUi(features = {}) {
  const enabled = features?.custom_passport_count === true;
  const opt = document.getElementById('optDeskPassCustom');
  const sel = document.getElementById('passCount');
  const wrap = document.getElementById('passCustomWrap');
  if (opt) opt.style.display = enabled ? '' : 'none';
  if (!enabled && sel && sel.value === 'custom') {
    sel.value = '8';
  }
  if (wrap && sel) {
    wrap.style.display = enabled && sel.value === 'custom' ? 'block' : 'none';
  }
  if (typeof renderPassportCanvas === 'function') renderPassportCanvas();
}

function readFeatureToggles(selector) {
  const flags = {};
  document.querySelectorAll(selector).forEach((el) => {
    flags[el.dataset.featureKey] = Boolean(el.checked);
  });
  return flags;
}

function renderMobilePreviewList(listElId, shopTitleId, shopName, flags = {}) {
  const titleEl = document.getElementById(shopTitleId);
  const listEl = document.getElementById(listElId);
  if (titleEl) titleEl.textContent = resolveDisplayShopName(shopName);
  if (!listEl) return;
  const activeItems = FEATURE_LABELS.filter(([key]) => isFeatureEnabledFlag(flags, key));
  listEl.innerHTML =
    '<div class="mobile-preview-pill">Send File / Direct Print</div>' +
    activeItems.map(([, label]) => `<div class="mobile-preview-pill">${escapeHtml(label)}</div>`).join('');
}

function syncFeatureTogglesUI(selector, listElId, shopTitleId, shopName, features = {}) {
  document.querySelectorAll(selector).forEach((el) => {
    const key = el.dataset.featureKey;
    el.checked = isFeatureEnabledFlag(features, key);
  });
  renderMobilePreviewList(listElId, shopTitleId, shopName, features || {});
  if (selector === '.prof-feature-toggle') {
    syncDesktopPassportCustomUi(features || {});
  }
}

document.querySelectorAll('.prof-feature-toggle').forEach((el) => {
  el.addEventListener('change', async () => {
    const prevFlags = { ...(state.currentAdmin?.mobileFeatures || state.session?.mobileFeatures || {}) };
    const flags = readFeatureToggles('.prof-feature-toggle');
    const shopName = resolveDisplayShopName(
      document.getElementById('profShopName')?.value.trim() || state.currentAdmin?.shopName || state.config.shopName
    );
    renderMobilePreviewList('profMobilePreviewList', 'profPreviewShopName', shopName, flags);
    syncDesktopPassportCustomUi(flags);
    if (!state.authToken) {
      syncFeatureTogglesUI('.prof-feature-toggle', 'profMobilePreviewList', 'profPreviewShopName', shopName, prevFlags);
      showAppToast('Please sign in to save Mobile QR Controls.', true);
      return;
    }
    const seq = ++profFeaturePatchSeq;
    profFeaturePatchInFlight += 1;
    try {
      const res = await apiFetch('/api/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobileFeatures: flags }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.account) {
        throw new Error(data.error || 'Failed to save Mobile QR feature setting.');
      }
      if (seq === profFeaturePatchSeq) {
        state.currentAdmin = data.account;
        if (state.session) {
          state.session.mobileFeatures = data.account.mobileFeatures;
          if (state.session.shop) state.session.shop.mobileFeatures = data.account.mobileFeatures;
        }
        localStorage.setItem('sk_desk_user', JSON.stringify(data.account));
        syncFeatureTogglesUI(
          '.prof-feature-toggle',
          'profMobilePreviewList',
          'profPreviewShopName',
          resolveDisplayShopName(data.account.shopName),
          data.account.mobileFeatures
        );
        if (state.editingUserId && state.editingUserId === data.account.id) {
          state.editingUserAccount = data.account;
          syncFeatureTogglesUI(
            '.admin-feature-toggle',
            'adminUserMobilePreviewList',
            'adminUserPreviewShopName',
            resolveDisplayShopName(data.account.shopName),
            data.account.mobileFeatures
          );
        }
        showAppToast('Mobile QR feature saved & synced.');
      }
    } catch (err) {
      if (seq === profFeaturePatchSeq) {
        syncFeatureTogglesUI('.prof-feature-toggle', 'profMobilePreviewList', 'profPreviewShopName', shopName, prevFlags);
      }
      showAppToast(err?.message || 'Failed to save Mobile QR feature setting.', true);
    } finally {
      profFeaturePatchInFlight = Math.max(0, profFeaturePatchInFlight - 1);
    }
  });
});

document.querySelectorAll('.admin-feature-toggle').forEach((el) => {
  el.addEventListener('change', async () => {
    const targetUserId = state.editingUserId;
    const prevFlags = { ...(state.editingUserAccount?.mobileFeatures || {}) };
    const flags = readFeatureToggles('.admin-feature-toggle');
    const shopName = resolveDisplayShopName(
      document.getElementById('editAccShopName')?.value.trim() || state.editingUserAccount?.shopName || STUDYKART_BRAND_NAME
    );
    renderMobilePreviewList('adminUserMobilePreviewList', 'adminUserPreviewShopName', shopName, flags);
    if (!targetUserId) return;
    const seq = ++adminFeaturePatchSeq;
    adminFeaturePatchInFlight += 1;
    const fb = document.getElementById('userDetailSaveFeedback');
    try {
      const res = await apiFetch(`/api/admin/accounts/${encodeURIComponent(targetUserId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobileFeatures: flags }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.account) {
        throw new Error(data.error || 'Failed to save Mobile QR feature setting.');
      }
      if (seq === adminFeaturePatchSeq && state.editingUserId === targetUserId) {
        state.editingUserAccount = data.account;
        syncFeatureTogglesUI(
          '.admin-feature-toggle',
          'adminUserMobilePreviewList',
          'adminUserPreviewShopName',
          resolveDisplayShopName(data.account.shopName),
          data.account.mobileFeatures
        );
        if (data.account.id === state.currentAdmin?.id) {
          state.currentAdmin = data.account;
          if (state.session) {
            state.session.mobileFeatures = data.account.mobileFeatures;
            if (state.session.shop) state.session.shop.mobileFeatures = data.account.mobileFeatures;
          }
          localStorage.setItem('sk_desk_user', JSON.stringify(data.account));
          syncFeatureTogglesUI(
            '.prof-feature-toggle',
            'profMobilePreviewList',
            'profPreviewShopName',
            resolveDisplayShopName(data.account.shopName),
            data.account.mobileFeatures
          );
        }
        if (fb) {
          fb.style.display = 'block';
          fb.style.background = '#dcfce7';
          fb.style.color = '#15803d';
          fb.textContent = 'Mobile QR features synced in real time.';
        }
        showAppToast('Mobile QR feature saved & synced.');
      }
    } catch (err) {
      if (seq === adminFeaturePatchSeq && state.editingUserId === targetUserId) {
        syncFeatureTogglesUI('.admin-feature-toggle', 'adminUserMobilePreviewList', 'adminUserPreviewShopName', shopName, prevFlags);
      }
      if (fb) {
        fb.style.display = 'block';
        fb.style.background = '#fee2e2';
        fb.style.color = '#b91c1c';
        fb.textContent = err?.message || 'Update failed.';
      }
      showAppToast(err?.message || 'Failed to save Mobile QR feature setting.', true);
    } finally {
      adminFeaturePatchInFlight = Math.max(0, adminFeaturePatchInFlight - 1);
    }
  });
});

async function openAdminUserDetailView(userId) {
  if (state.currentAdmin?.role !== 'head_admin') {
    navigateToRoute('/profile', { replace: true });
    return;
  }
  const viewSeq = ++adminUserDetailSeq;
  state.editingUserId = userId;
  state.editingUserLogo = undefined;
  showDashboardTab('admin-user');
  const fb = document.getElementById('userDetailSaveFeedback');
  if (fb) fb.style.display = 'none';

  const res = await apiFetch(`/api/admin/accounts/${encodeURIComponent(userId)}`);
  if (viewSeq !== adminUserDetailSeq) return;
  if (!res.ok) {
    alert('Unable to load user details.');
    navigateToRoute('/profile');
    return;
  }
  const data = await res.json();
  if (viewSeq !== adminUserDetailSeq) return;
  const acc = data.account;
  state.editingUserAccount = acc;
  if (acc.id === state.currentAdmin?.id) {
    state.currentAdmin = acc;
    localStorage.setItem('sk_desk_user', JSON.stringify(acc));
  }
  document.getElementById('userDetailShopTitle').textContent = resolveDisplayShopName(acc.shopName);
  document.getElementById('userDetailSubtitle').textContent = `${acc.username} (${acc.role})`;
  const statusEl = document.getElementById('userDetailStatusTag');
  statusEl.textContent = acc.status;
  statusEl.className = `tag ${acc.status === 'active' ? 'tag-printed' : acc.status === 'suspended' ? 'tag-warning' : 'tag-rejected'}`;

  renderLogoInto(document.getElementById('userDetailHeaderLogo'), acc.shopLogo || '');
  renderLogoInto(document.getElementById('editAccLogoPreview'), acc.shopLogo || '');
  document.getElementById('userDetailQrImg').src = data.qrDataUrl || '';
  document.getElementById('userDetailQrToken').textContent = data.uploadUrl || acc.shopQrToken || '-';

  document.getElementById('editAccUser').value = acc.username || '';
  document.getElementById('editAccPassword').value = '';
  document.getElementById('editAccShopName').value = resolveDisplayShopName(acc.shopName);
  document.getElementById('editAccValidDate').value = acc.validUntil ? acc.validUntil.slice(0, 10) : '';
  document.getElementById('editAccRateBw').value = Number(acc.rateBw ?? 2);
  document.getElementById('editAccRateColor').value = Number(acc.rateColor ?? 10);
  document.getElementById('editAccRateDuplex').value = Number(acc.rateDuplex ?? 1.5);
  if (document.getElementById('editAccPlanFee')) {
    document.getElementById('editAccPlanFee').value = Number(acc.planFeeInr ?? 0);
  }
  if (document.getElementById('editAccPaidAmount')) {
    document.getElementById('editAccPaidAmount').value = Number(acc.paidAmountInr ?? 0);
  }
  document.getElementById('editAccCredits').value = Number(acc.creditsInr ?? 0);
  if (adminFeaturePatchInFlight === 0) {
    syncFeatureTogglesUI(
      '.admin-feature-toggle',
      'adminUserMobilePreviewList',
      'adminUserPreviewShopName',
      resolveDisplayShopName(acc.shopName),
      acc.mobileFeatures
    );
  }
}

document.getElementById('btnOpenProfile').addEventListener('click', () => {
  navigateToRoute('/profile');
});

document.getElementById('btnCloseProfile').addEventListener('click', () => {
  navigateToRoute('/');
});

document.getElementById('btnBackToProfileFromUser').addEventListener('click', () => {
  navigateToRoute('/profile');
});

document.getElementById('editAccLogoInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  state.editingUserLogo = await compressLogoToBase64(file);
  renderLogoInto(document.getElementById('editAccLogoPreview'), state.editingUserLogo);
});

document.getElementById('btnUserClearLogo').addEventListener('click', () => {
  state.editingUserLogo = '';
  document.getElementById('editAccLogoInput').value = '';
  renderLogoInto(document.getElementById('editAccLogoPreview'), '');
});

async function patchAdminUser(payload, successMsg = 'Saved changes.') {
  if (!state.editingUserId) return;
  const fb = document.getElementById('userDetailSaveFeedback');
  const res = await apiFetch(`/api/admin/accounts/${encodeURIComponent(state.editingUserId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    fb.style.display = 'block';
    fb.style.background = '#fee2e2';
    fb.style.color = '#b91c1c';
    fb.textContent = data.error || 'Update failed.';
    return;
  }
  if (data.account) {
    state.editingUserAccount = data.account;
    if (data.account.id === state.currentAdmin?.id) {
      state.currentAdmin = data.account;
      localStorage.setItem('sk_desk_user', JSON.stringify(data.account));
      if (state.session) {
        state.session.mobileFeatures = data.account.mobileFeatures;
        if (state.session.shop) state.session.shop.mobileFeatures = data.account.mobileFeatures;
      }
      syncFeatureTogglesUI(
        '.prof-feature-toggle',
        'profMobilePreviewList',
        'profPreviewShopName',
        resolveDisplayShopName(data.account.shopName),
        data.account.mobileFeatures
      );
    }
  }
  await openAdminUserDetailView(state.editingUserId);
  const fb2 = document.getElementById('userDetailSaveFeedback');
  fb2.style.display = 'block';
  fb2.style.background = '#dcfce7';
  fb2.style.color = '#15803d';
  fb2.textContent = successMsg;
}

document.getElementById('btnSaveUserDetail').addEventListener('click', async () => {
  const payload = {
    username: document.getElementById('editAccUser').value.trim(),
    shopName: document.getElementById('editAccShopName').value.trim(),
    rateBw: Number(document.getElementById('editAccRateBw').value ?? 2),
    rateColor: Number(document.getElementById('editAccRateColor').value ?? 10),
    rateDuplex: Number(document.getElementById('editAccRateDuplex').value ?? 1.5),
    planFeeInr: Number(document.getElementById('editAccPlanFee')?.value ?? 0),
    paidAmountInr: Number(document.getElementById('editAccPaidAmount')?.value ?? 0),
    creditsInr: Number(document.getElementById('editAccCredits').value ?? 0),
  };
  const newPass = document.getElementById('editAccPassword').value;
  if (newPass) payload.password = newPass;
  const validDate = document.getElementById('editAccValidDate').value;
  if (validDate) payload.validUntil = `${validDate}T23:59:59.000Z`;
  if (state.editingUserLogo !== undefined) payload.shopLogo = state.editingUserLogo;
  await patchAdminUser(payload, 'User profile, credentials & pricing updated.');
});

document.getElementById('btnUserExtend30').addEventListener('click', () => patchAdminUser({ addDays: 30 }, 'Extended validity by +30 days.'));
document.getElementById('btnUserExtend90').addEventListener('click', () => patchAdminUser({ addDays: 90 }, 'Extended validity by +90 days.'));
document.getElementById('btnUserReactivate').addEventListener('click', () => patchAdminUser({ status: 'active' }, 'Account reactivated.'));
document.getElementById('btnUserSuspend').addEventListener('click', () => patchAdminUser({ status: 'suspended' }, 'Account suspended.'));
document.getElementById('btnUserBlock').addEventListener('click', () => patchAdminUser({ status: 'blocked' }, 'Account blocked.'));

document.getElementById('btnUserDelete').addEventListener('click', () => {
  if (!state.editingUserId) return;
  const shopLabel = document.getElementById('editAccShopName')?.value.trim() || 'this shop';
  const userLabel = document.getElementById('editAccUser')?.value.trim() || '';
  const txtEl = document.getElementById('deleteUserConfirmText');
  if (txtEl) {
    txtEl.textContent = `Are you sure you want to permanently delete ${shopLabel}${userLabel ? ` (${userLabel})` : ''}? Its QR code and credentials will stop working immediately.`;
  }
  document.getElementById('deleteUserConfirmModal')?.classList.add('open');
});

document.getElementById('btnCancelDeleteUser')?.addEventListener('click', () => {
  document.getElementById('deleteUserConfirmModal')?.classList.remove('open');
});

document.getElementById('btnConfirmDeleteUser')?.addEventListener('click', async () => {
  document.getElementById('deleteUserConfirmModal')?.classList.remove('open');
  if (!state.editingUserId) return;
  const res = await apiFetch(`/api/admin/accounts/${encodeURIComponent(state.editingUserId)}`, { method: 'DELETE' });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to delete user');
  showAppToast('Shop user account deleted.');
  navigateToRoute('/profile');
});

document.getElementById('btnSaveProfile').addEventListener('click', async () => {
  const mode = document.getElementById('profPaymentMode').value;
  const rzpKeyId = document.getElementById('profRzpKeyId').value.trim();
  const rzpKeySecret = document.getElementById('profRzpKeySecret').value.trim();
  const upiId = document.getElementById('profUpiId').value.trim();

  if (mode === 'razorpay' && (!rzpKeyId || (!rzpKeySecret && !state.config?.hasRazorpaySecret))) {
    alert('Please paste both Razorpay Key ID and Key Secret to activate Razorpay.');
    return;
  }
  if (mode === 'upi' && !upiId) {
    alert('Please enter your Shop UPI ID.');
    return;
  }

  const nextShopName = resolveDisplayShopName(document.getElementById('profShopName').value.trim());
  const rateBw = Number(document.getElementById('profRateBw').value) || 0;
  const rateColor = Number(document.getElementById('profRateColor').value) || 0;

  if (state.authToken) {
    const mobileFeatures = readFeatureToggles('.prof-feature-toggle');
    const profRes = await apiFetch('/api/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shopName: nextShopName,
        shopLogo: state.ownLogoDraft,
        rateBw,
        rateColor,
        mobileFeatures,
      }),
    });
    if (profRes.ok) {
      const profData = await profRes.json();
      if (profData.account) {
        state.currentAdmin = profData.account;
        localStorage.setItem('sk_desk_user', JSON.stringify(profData.account));
        applyDesktopRbac(profData.account);
        if (state.session) {
          state.session.mobileFeatures = profData.account.mobileFeatures;
          if (state.session.shop) state.session.shop.mobileFeatures = profData.account.mobileFeatures;
        }
      }
    } else {
      const errData = await profRes.json().catch(() => ({}));
      showAppToast(errData.error || 'Failed to save profile settings.', true);
    }
  }

  const configPatch = {
    setupCompleted: true,
    shopName: nextShopName,
    qrTagline:
      document.getElementById('profQrTagline').value.trim() ||
      'Scan & Print Instantly • Fast, Private & Auto-Deleted',
    rateBwPerPage: rateBw,
    rateColorPerPage: rateColor,
    rateSpecialSheet: Number(document.getElementById('profRateSpecial').value) || 0,
    ratePassport6: Number(document.getElementById('profRatePass6').value) || 0,
    ratePassport8: Number(document.getElementById('profRatePass8').value) || 0,
    ratePassport12: Number(document.getElementById('profRatePass12').value) || 0,
    paymentMode: mode,
    razorpayKeyId: rzpKeyId,
    ...(rzpKeySecret ? { razorpayKeySecret: rzpKeySecret } : {}),
    upiId: upiId,
    connectionMode: document.getElementById('connectionModeSelect').value,
    bwPrinter: document.getElementById('bwPrinterSelect').value,
    colorPrinter: document.getElementById('colorPrinterSelect').value,
    autoPrint: document.getElementById('autoPrintToggle').checked,
    autoDelete: document.getElementById('autoDeleteToggle').checked,
    defaultDuplex: document.getElementById('defaultDuplexToggle').checked,
    theme: readThemeControllerValues(),
  };
  if (state.currentAdmin?.role === 'head_admin') {
    configPatch.requireAccountLogin = document.getElementById('requireLoginToggle').checked;
    const manualUrl = document.getElementById('profSupaUrl').value.trim();
    const manualKey = document.getElementById('profSupaKey').value.trim();
    if (manualUrl) configPatch.supabaseUrl = manualUrl;
    if (manualKey) configPatch.supabaseServiceKey = manualKey;
  }

  await persistConfig(configPatch);
  applyThemeConfig(configPatch.theme);
  await loadSession();
  navigateToRoute(state.currentAdmin?.role === 'head_admin' ? '/admin/dashboard' : '/');
});

// --- Session & Permanent QR Code + Reset Warning Modal ---
async function loadSession() {
  const res = await apiFetch('/api/session');
  if (!res.ok) return;
  const data = await res.json();
  state.session = data;
  if (data.config && configPatchInFlight === 0) {
    state.config = { ...state.config, ...data.config };
  }
  if (data.mobileFeatures && state.currentAdmin && profFeaturePatchInFlight === 0) {
    state.currentAdmin.mobileFeatures = {
      ...(state.currentAdmin.mobileFeatures || {}),
      ...data.mobileFeatures,
    };
    localStorage.setItem('sk_desk_user', JSON.stringify(state.currentAdmin));
  }
  document.getElementById('qrImage').src = data.qrDataUrl;
  document.getElementById('uploadUrlText').textContent = data.uploadUrl;
  document.getElementById('btnOpenMobile').href = data.uploadUrl;
  const profQr = document.getElementById('profQrImage');
  const profUrl = document.getElementById('profQrUrlText');
  if (profQr) profQr.src = data.qrDataUrl;
  if (profUrl) profUrl.textContent = data.uploadUrl;
  if (configPatchInFlight === 0) {
    applyConfigToControls();
  }
  applyShopIdentityUI(state.currentAdmin || data.shop);

  if (!state.config.setupCompleted) {
    openSetupModal();
  }
}

function openResetQrConfirmModal(targetUserId = null) {
  state.pendingResetTargetUserId = targetUserId;
  document.getElementById('resetQrConfirmModal').classList.add('open');
}

document.getElementById('btnRotateQr').addEventListener('click', () => openResetQrConfirmModal(null));
document.getElementById('btnProfResetQr').addEventListener('click', () => openResetQrConfirmModal(null));
document.getElementById('btnUserResetQr').addEventListener('click', () => openResetQrConfirmModal(state.editingUserId));

document.getElementById('btnCancelResetQr').addEventListener('click', () => {
  state.pendingResetTargetUserId = null;
  document.getElementById('resetQrConfirmModal').classList.remove('open');
});

document.getElementById('btnConfirmResetQr').addEventListener('click', async () => {
  document.getElementById('resetQrConfirmModal').classList.remove('open');
  if (state.pendingResetTargetUserId) {
    const uid = state.pendingResetTargetUserId;
    state.pendingResetTargetUserId = null;
    await patchAdminUser({ resetQrToken: true }, 'User QR Code reset. Old QR code is now disabled.');
    return;
  }

  const endpoint = state.authToken ? '/api/session/reset-qr' : '/api/session/rotate';
  const res = await apiFetch(endpoint, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to reset QR Code');
  state.session = { ...state.session, token: data.token, uploadUrl: data.uploadUrl, qrDataUrl: data.qrDataUrl };
  if (data.account) {
    state.currentAdmin = data.account;
    localStorage.setItem('sk_desk_user', JSON.stringify(data.account));
  }
  document.getElementById('qrImage').src = data.qrDataUrl;
  document.getElementById('uploadUrlText').textContent = data.uploadUrl;
  document.getElementById('btnOpenMobile').href = data.uploadUrl;
  const profQr = document.getElementById('profQrImage');
  const profUrl = document.getElementById('profQrUrlText');
  if (profQr) profQr.src = data.qrDataUrl;
  if (profUrl) profUrl.textContent = data.uploadUrl;
});

document.getElementById('btnProfDownloadQr').addEventListener('click', () => {
  document.getElementById('btnDownloadQrPoster').click();
});

document.getElementById('btnCopyUrl').addEventListener('click', async () => {
  if (!state.session) return;
  await navigator.clipboard.writeText(state.session.uploadUrl);
  const btn = document.getElementById('btnCopyUrl');
  btn.textContent = 'Copied!';
  setTimeout(() => (btn.textContent = 'Copy URL'), 1200);
});

function loadPosterImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
    if (img.complete && img.naturalWidth > 0) resolve(img);
  });
}

document.getElementById('btnDownloadQrPoster').addEventListener('click', async () => {
  const qrSrc = document.getElementById('qrImage').src;
  if (!qrSrc || !state.session) return;

  const qrImg = await loadPosterImage(qrSrc);
  if (!qrImg) return showAppToast('QR image is still loading. Please try again.', true);

  const customLogo = state.currentAdmin?.shopLogo || state.session?.shop?.shopLogo || '';
  let logoImg = customLogo && /^data:image\//i.test(customLogo) ? await loadPosterImage(customLogo) : null;
  if (!logoImg) logoImg = await loadPosterImage('/assets/logo.png');
  if (!logoImg) logoImg = await loadPosterImage('/assets/logo.svg');

  const c = document.createElement('canvas');
  c.width = 1200;
  c.height = 1600;
  const ctx = c.getContext('2d');

  // Background
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, c.width, c.height);

  // Header gradient
  const grad = ctx.createLinearGradient(0, 0, 1200, 380);
  grad.addColorStop(0, '#0f172a');
  grad.addColorStop(1, '#1e3a8a');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1200, 380);

  // Shop / Brand Identity
  const shopName = resolveDisplayShopName(state.currentAdmin?.shopName || state.config.shopName);
  const tagline = state.config.qrTagline || 'Scan & Print Instantly • Fast, Private & Auto-Deleted';

  // Crisp Brand Logo Badge in Header
  if (logoImg) {
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(536, 36, 128, 128, 28);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(542, 42, 116, 116, 24);
    ctx.clip();
    ctx.drawImage(logoImg, 542, 42, 116, 116);
    ctx.restore();
  }

  ctx.fillStyle = '#93c5fd';
  ctx.font = '700 28px Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('WI-FI SELF-SERVICE PRINT COUNTER', 600, 206, 1080);

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 62px Segoe UI, sans-serif';
  ctx.fillText(shopName, 600, 282, 1080);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '600 28px Segoe UI, sans-serif';
  ctx.fillText(
    shopName === STUDYKART_BRAND_NAME
      ? 'Zero Cables  •  No App Install  •  Auto-Deleted'
      : `Powered by ${STUDYKART_BRAND_NAME}  •  Zero Cables  •  Auto-Deleted`,
    600,
    338,
    1080
  );

  // White QR Card
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(190, 430, 820, 820, 36);
  ctx.fill();
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 4;
  ctx.stroke();

  ctx.drawImage(qrImg, 250, 490, 700, 700);

  // Bottom Message & Brand Footer
  ctx.fillStyle = '#0f172a';
  ctx.font = '800 52px Segoe UI, sans-serif';
  ctx.fillText('Scan & Print', 600, 1332, 1080);

  ctx.fillStyle = '#0284c7';
  ctx.font = '700 30px Segoe UI, sans-serif';
  ctx.fillText(tagline, 600, 1392, 1080);

  ctx.fillStyle = '#475569';
  ctx.font = '600 26px Segoe UI, sans-serif';
  ctx.fillText('1. Connect to Shop Wi-Fi   2. Scan QR   3. Upload & Print', 600, 1456, 1080);

  ctx.fillStyle = '#64748b';
  ctx.font = '500 22px Consolas, monospace';
  ctx.fillText(state.session.uploadUrl, 600, 1510, 1080);

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 24px Segoe UI, sans-serif';
  ctx.fillText(STUDYKART_BRAND_NAME, 600, 1560, 1080);

  const link = document.createElement('a');
  link.download = `${shopName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-qr-standee.png`;
  link.href = c.toDataURL('image/png');
  link.click();
});

document.getElementById('connectionModeSelect').addEventListener('change', (e) => {
  persistConfig({ setupCompleted: true, connectionMode: e.target.value });
});

document.getElementById('defaultDuplexToggle').addEventListener('change', (e) => {
  persistConfig({ defaultDuplex: e.target.checked });
});

document.getElementById('requireLoginToggle').addEventListener('change', (e) => {
  if (state.currentAdmin?.role !== 'head_admin') return;
  persistConfig({ requireAccountLogin: e.target.checked });
});

document.getElementById('autoPrintToggle').addEventListener('change', (e) => {
  persistConfig({ autoPrint: e.target.checked });
});

document.getElementById('autoDeleteToggle').addEventListener('change', (e) => {
  persistConfig({ autoDelete: e.target.checked });
});

// --- Printers ---
let autoBindPrinterDoneForToken = '';
async function loadPrinters() {
  let printers = null;
  try {
    if (window.electronAPI?.getPrinters) {
      printers = await window.electronAPI.getPrinters();
    } else {
      const res = await fetch('/api/printers');
      if (!res.ok) throw new Error('Printers endpoint unavailable');
      const data = await res.json();
      printers = data.printers || [];
      state.cloudMode = Boolean(data.cloudMode);
    }
    state.printersFetchFailed = false;
  } catch {
    state.printersFetchFailed = true;
    updateStatusPill();
    return;
  }
  state.printers = printers || [];

  if (!state.authToken && window.electronAPI?.getConfig && configPatchInFlight === 0) {
    state.config = await window.electronAPI.getConfig();
  }

  const bwSel = document.getElementById('bwPrinterSelect');
  const colSel = document.getElementById('colorPrinterSelect');

  [bwSel, colSel].forEach((sel) => {
    if (!sel) return;
    sel.innerHTML = '<option value="">System Print Dialog (Ask Each Time)</option>';
    state.printers.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.name;
      const portLabel = p.portName ? ` [${p.portName}]` : '';
      opt.textContent = `${p.displayName || p.name}${portLabel}`;
      sel.appendChild(opt);
    });
  });

  // Auto-bind connected physical USB/LAN printer cleanly if none selected yet in this account
  const autoPhys = findConnectedPhysicalPrinter(state.printers, state.config.connectionMode);
  const autoKey = state.currentAdmin?.id || 'local';
  if (autoPhys && autoPhys.online !== false && (!state.config.bwPrinter || !state.config.colorPrinter)) {
    const nextBw = state.config.bwPrinter || autoPhys.name;
    const nextCol = state.config.colorPrinter || autoPhys.name;
    state.config.bwPrinter = nextBw;
    state.config.colorPrinter = nextCol;
    if (autoBindPrinterDoneForToken !== autoKey && state.authToken) {
      autoBindPrinterDoneForToken = autoKey;
      persistConfig({ setupCompleted: true, bwPrinter: nextBw, colorPrinter: nextCol }).catch(() => {});
    }
  }

  if (bwSel && document.activeElement !== bwSel) bwSel.value = state.config.bwPrinter || '';
  if (colSel && document.activeElement !== colSel) colSel.value = state.config.colorPrinter || '';

  const usbPrinters = state.printers.filter((p) => p.kind === 'usb');
  const lanPrinters = state.printers.filter((p) => p.kind === 'lan');
  const infoEl = document.getElementById('detectedPrinterInfo');
  if (infoEl) {
    if (usbPrinters.length) {
      infoEl.textContent = `USB Detected: ${usbPrinters.map((p) => `${p.displayName} (${p.portName})`).join(', ')}`;
    } else if (lanPrinters.length) {
      infoEl.textContent = `LAN Detected: ${lanPrinters.map((p) => p.displayName).join(', ')}`;
    } else {
      infoEl.textContent = 'No physical USB/LAN printer found yet — connect printer or pick below.';
    }
  }

  updateStatusPill();
  if (document.getElementById('setupModal')?.classList.contains('open')) {
    populateWizardPrinterDropdown();
  }
}

document.getElementById('bwPrinterSelect').addEventListener('change', (e) => {
  persistConfig({ setupCompleted: true, bwPrinter: e.target.value });
});

document.getElementById('colorPrinterSelect').addEventListener('change', (e) => {
  persistConfig({ setupCompleted: true, colorPrinter: e.target.value });
});

document.getElementById('btnRefreshPrinters').addEventListener('click', loadPrinters);

// --- Print Queue ---
async function loadJobs() {
  const res = await apiFetch('/api/jobs');
  if (!res.ok) {
    state.jobs = [];
    renderQueue();
    return;
  }
  const data = await res.json();
  state.jobs = data.jobs || [];
  renderQueue();
}

function renderQueue() {
  const pendingCount = state.jobs.filter((j) => ['pending', 'printing', 'awaiting_payment'].includes(j.status)).length;
  const printedCount = state.jobs.filter((j) => j.status === 'printed').length;
  const revenueTotal = state.jobs
    .filter((j) => j.paymentStatus === 'paid')
    .reduce((sum, j) => sum + (Number(j.amountInr) || 0), 0);

  const elPend = document.getElementById('statPending');
  const elPrn = document.getElementById('statPrinted');
  const elRev = document.getElementById('statRevenue');
  if (elPend) elPend.textContent = String(pendingCount);
  if (elPrn) elPrn.textContent = String(printedCount);
  if (elRev) elRev.textContent = `₹${revenueTotal.toFixed(0)}`;

  const container = document.getElementById('queueList');
  if (!state.jobs.length) {
    container.innerHTML =
      '<div class="empty-state">No print jobs yet. Ask a customer to scan the counter QR code or add a file from the Print Tools.</div>';
    return;
  }

  container.innerHTML = '';
  const activeQueue = state.jobs.filter((j) => ['pending', 'printing'].includes(j.status));
  state.jobs.forEach((job) => {
    const fifoIdx = activeQueue.findIndex((q) => q.id === job.id);
    const fifoTag = fifoIdx >= 0 ? `<span class="tag mono">#${fifoIdx + 1} FIFO</span>` : '';
    const card = document.createElement('div');
    card.className = 'job-card';

    const isImg = job.mimeType?.startsWith('image/');
    const thumbHtml =
      isImg && job.previewUrl
        ? `<img src="${job.previewUrl}" alt="preview" />`
        : `<span>${job.mimeType === 'application/pdf' ? 'PDF' : 'FILE'}</span>`;

    const statusTag =
      job.status === 'awaiting_payment'
        ? `<span class="tag tag-warning">Awaiting Payment (&#8377;${job.amountInr || 0})</span>`
        : job.status === 'printed'
        ? '<span class="tag tag-printed">Printed &amp; Purged</span>'
        : job.status === 'rejected'
        ? '<span class="tag tag-rejected">Rejected &amp; Purged</span>'
        : job.status === 'error'
        ? `<span class="tag tag-rejected" title="${escapeHtml(job.errorMessage || '')}">Print Failed: ${escapeHtml(job.errorMessage || 'Hardware Error')}</span>`
        : `<span class="tag">${escapeHtml(job.status.toUpperCase())}</span>`;

    const paidTag =
      job.paymentStatus === 'paid'
        ? `<span class="tag tag-printed">Paid &#8377;${job.amountInr || 0}</span>`
        : '';

    const inlineControls = job.previewUrl
      ? `<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:8px; align-items:center;">
          <select class="job-opt" data-field="colorMode" data-id="${escapeHtml(job.id)}" style="padding:4px 6px; border:1px solid #cbd5e1; border-radius:6px; font-size:12px;">
            <option value="bw" ${job.colorMode === 'bw' ? 'selected' : ''}>B&amp;W</option>
            <option value="color" ${job.colorMode === 'color' ? 'selected' : ''}>Color</option>
          </select>
          <select class="job-opt" data-field="paperSize" data-id="${escapeHtml(job.id)}" style="padding:4px 6px; border:1px solid #cbd5e1; border-radius:6px; font-size:12px;">
            <option value="A4" ${job.paperSize === 'A4' ? 'selected' : ''}>A4</option>
            <option value="4x6" ${job.paperSize === '4x6' ? 'selected' : ''}>4x6</option>
            <option value="Letter" ${job.paperSize === 'Letter' ? 'selected' : ''}>Letter</option>
            <option value="Legal" ${job.paperSize === 'Legal' ? 'selected' : ''}>Legal</option>
            <option value="A5" ${job.paperSize === 'A5' ? 'selected' : ''}>A5</option>
          </select>
          <select class="job-opt" data-field="orientation" data-id="${escapeHtml(job.id)}" style="padding:4px 6px; border:1px solid #cbd5e1; border-radius:6px; font-size:12px;">
            <option value="portrait" ${job.orientation !== 'landscape' ? 'selected' : ''}>Portrait</option>
            <option value="landscape" ${job.orientation === 'landscape' ? 'selected' : ''}>Landscape</option>
          </select>
          <select class="job-opt" data-field="pageMarginMm" data-id="${escapeHtml(job.id)}" title="Print Page Margin" style="padding:4px 6px; border:1px solid #cbd5e1; border-radius:6px; font-size:12px;">
            <option value="0" ${Number(job.pageMarginMm || 0) === 0 ? 'selected' : ''}>No Margin (Nano)</option>
            <option value="4" ${Number(job.pageMarginMm || 0) === 4 ? 'selected' : ''}>4mm Slim</option>
            <option value="8" ${Number(job.pageMarginMm || 0) === 8 ? 'selected' : ''}>8mm Std</option>
            <option value="12" ${Number(job.pageMarginMm || 0) === 12 ? 'selected' : ''}>12mm Wide</option>
          </select>
          <label style="font-size:12px; color:#475569; display:inline-flex; align-items:center; gap:4px;">
            Qty:
            <input type="number" class="job-opt" data-field="copies" data-id="${escapeHtml(job.id)}" min="1" max="99" value="${Number(job.copies) || 1}" style="width:52px; padding:3px 6px; border:1px solid #cbd5e1; border-radius:6px; font-size:12px;" />
          </label>
        </div>`
      : '';

    card.innerHTML = `
      <div class="job-main">
        <div class="job-thumb">${thumbHtml}</div>
        <div class="job-meta">
          <h4 title="${escapeHtml(job.originalName)}">${escapeHtml(job.originalName)}</h4>
          <div class="job-tags">
            ${fifoTag}
            <span class="tag mono">${escapeHtml(job.id)}</span>
            <span class="tag ${job.colorMode === 'color' ? 'tag-color' : 'tag-bw'}">
              ${job.colorMode === 'color' ? 'Color' : 'B&W'}
            </span>
            <span class="tag">${job.duplex ? 'Double-Sided' : 'Single-Sided'}</span>
            <span class="tag">${Number(job.copies) || 1} ${job.copies > 1 ? 'copies' : 'copy'}</span>
            <span class="tag">${escapeHtml(job.paperSize)}</span>
            <span class="tag">${job.orientation === 'landscape' ? 'Landscape' : 'Portrait'}</span>
            ${job.pageRange && job.pageRange !== 'all' ? `<span class="tag">Pages: ${escapeHtml(job.pageRange)}</span>` : ''}
            <span class="tag">${formatBytes(job.sizeBytes)}</span>
            <span class="tag">${escapeHtml(job.customerName)}</span>
            ${paidTag}
            ${statusTag}
          </div>
          ${inlineControls}
        </div>
      </div>
      <div class="btn-row job-actions">
        ${
          job.previewUrl
            ? `<button class="btn" data-action="preview" data-id="${escapeHtml(job.id)}">Preview</button>
               ${
                 job.status === 'awaiting_payment'
                   ? `<button class="btn btn-success" data-action="mark-paid" data-id="${escapeHtml(job.id)}">Paid &amp; Print</button>`
                   : `<button class="btn btn-primary" data-action="print" data-id="${escapeHtml(job.id)}">${
                       job.status === 'printing' ? 'Retry Print' : 'Print'
                     }</button>`
               }
               <button class="btn btn-danger" data-action="reject" data-id="${escapeHtml(job.id)}">Reject</button>`
            : `<button class="btn" data-action="remove" data-id="${escapeHtml(job.id)}">Clear</button>`
        }
      </div>
    `;

    card.querySelectorAll('.job-opt').forEach((el) => {
      el.addEventListener('change', async () => {
        const res = await apiFetch(`/api/jobs/${el.dataset.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [el.dataset.field]: el.value }),
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.job) {
            const idx = state.jobs.findIndex((j) => j.id === data.job.id);
            if (idx !== -1) state.jobs[idx] = data.job;
            const prevModal = document.getElementById('previewModal');
            const prevIframe = document.querySelector('#previewBody iframe');
            if (prevModal?.classList.contains('open') && prevIframe && prevIframe.src.includes(`/api/jobs/${data.job.id}/print-view`)) {
              document.getElementById('previewTitle').textContent = `Preview: ${data.job.originalName} (${data.job.orientation === 'landscape' ? 'Landscape' : 'Portrait'} • ${data.job.paperSize})`;
              prevIframe.src = `/api/jobs/${data.job.id}/print-view?ts=${Date.now()}`;
            }
          }
        }
      });
    });

    card.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => handleJobAction(btn.dataset.action, btn.dataset.id));
    });

    container.appendChild(card);
  });
}

async function handleJobAction(action, id) {
  const job = state.jobs.find((j) => j.id === id);
  if (!job) return;

  if (action === 'mark-paid') {
    await apiFetch(`/api/jobs/${id}/mark-paid`, { method: 'POST' });
    return;
  }

  if (action === 'preview') {
    document.getElementById('previewTitle').textContent = `Preview: ${job.originalName} (${job.orientation === 'landscape' ? 'Landscape' : 'Portrait'} • ${job.paperSize})`;
    document.getElementById('previewBody').innerHTML = `<iframe src="/api/jobs/${job.id}/print-view?ts=${Date.now()}" style="width:100%; height:64vh; border:none; background:#e2e8f0; border-radius:8px;"></iframe>`;
    document.getElementById('previewModal').classList.add('open');
    return;
  }

  if (action === 'print') {
    const printerName =
      job.colorMode === 'color'
        ? document.getElementById('colorPrinterSelect').value
        : document.getElementById('bwPrinterSelect').value;

    if (window.electronAPI?.printJob) {
      await window.electronAPI.printJob({
        id: job.id,
        copies: job.copies,
        colorMode: job.colorMode,
        paperSize: job.paperSize,
        orientation: job.orientation || 'portrait',
        printerName,
      });
    } else {
      window.open(`/api/jobs/${job.id}/print-view`, '_blank');
      setTimeout(() => {
        apiFetch(`/api/jobs/${id}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'printed' }),
        }).catch(() => {});
      }, 3500);
    }
  } else if (action === 'reject') {
    await apiFetch(`/api/jobs/${id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'rejected' }),
    });
  } else if (action === 'remove') {
    await apiFetch(`/api/jobs/${id}`, { method: 'DELETE' });
  }
}

document.getElementById('localQuickUpload').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  await sendBlobToQueue(file, file.name, 'bw', 'A4');
  e.target.value = '';
});

const deskDropEl = document.getElementById('deskQuickDropzone');
if (deskDropEl) {
  ['dragenter', 'dragover'].forEach((evtName) => {
    deskDropEl.addEventListener(evtName, (e) => {
      e.preventDefault();
      deskDropEl.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evtName) => {
    deskDropEl.addEventListener(evtName, (e) => {
      e.preventDefault();
      deskDropEl.classList.remove('dragover');
    });
  });
  deskDropEl.addEventListener('drop', async (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) await sendBlobToQueue(file, file.name, 'bw', 'A4');
  });
}

// SSE Live Updates (Scoped strictly to authenticated user's own workspace/jobs)
let events = null;
window.addEventListener('online', () => updateStatusPill());
window.addEventListener('offline', () => updateStatusPill());
function isJobForCurrentUser(job) {
  const activeId = state.currentAdmin?.id || null;
  if (activeId) return job?.ownerAccountId === activeId;
  return !job?.ownerAccountId;
}

function reconnectEvents() {
  if (events) {
    try { events.close(); } catch {}
  }
  state.sseHealthy = true;
  const evUrl = state.authToken ? `/api/events?authToken=${encodeURIComponent(state.authToken)}` : '/api/events';
  events = new EventSource(evUrl);
  events.onopen = () => {
    state.sseHealthy = true;
    state.printersFetchFailed = false;
    updateStatusPill();
  };
  events.onerror = () => {
    if (events?.readyState === EventSource.CLOSED) {
      state.sseHealthy = false;
      updateStatusPill();
    }
  };
  events.addEventListener('job_added', (e) => {
    const job = JSON.parse(e.data);
    if (!isJobForCurrentUser(job)) return;
    if (!state.jobs.some((j) => j.id === job.id)) {
      state.jobs.unshift(job);
      renderQueue();
      playTunTunAlert(job.id);
    }
  });
  events.addEventListener('job_updated', (e) => {
    const updated = JSON.parse(e.data);
    if (!isJobForCurrentUser(updated)) return;
    const idx = state.jobs.findIndex((j) => j.id === updated.id);
    if (idx !== -1) state.jobs[idx] = updated;
    else state.jobs.unshift(updated);
    renderQueue();
    if (updated.status === 'error') {
      loadPrinters();
      showAppToast(updated.errorMessage || 'Printer Offline: Please connect your printer.', true);
    }
  });
  events.addEventListener('job_removed', (e) => {
    const { id } = JSON.parse(e.data);
    state.jobs = state.jobs.filter((j) => j.id !== id);
    renderQueue();
  });
  events.addEventListener('global_broadcast', (e) => {
    const b = JSON.parse(e.data);
    if (b.targetScope === 'all' || b.targetScope === state.currentAdmin?.id) {
      showBroadcastBanner(b);
    }
    if (document.getElementById('tab-broadcast')?.classList.contains('active')) {
      loadBroadcastHistory();
    }
  });
  events.addEventListener('heartbeat_updated', () => {
    if (document.getElementById('tab-broadcast')?.classList.contains('active')) {
      loadTerminalHeartbeats();
    }
  });
  events.addEventListener('support_updated', (e) => {
    const payload = JSON.parse(e.data || '{}');
    if (document.getElementById('tab-support')?.classList.contains('active')) {
      loadUserSupportTickets(payload.ticketId || state.activeUserTicketId);
    }
    if (document.getElementById('tab-admin-support')?.classList.contains('active')) {
      loadAdminSupportInbox();
      if (state.adminActiveTicketId && (!payload.ticketId || state.adminActiveTicketId === payload.ticketId)) {
        openAdminSupportDetail(state.adminActiveTicketId);
      }
    }
  });
  events.addEventListener('config_updated', (e) => {
    try {
      if (configPatchInFlight > 0) return;
      const cfg = JSON.parse(e.data || '{}');
      state.config = { ...(state.config || {}), ...cfg };
      applyConfigToControls();
    } catch {}
  });
  events.addEventListener('app_update_available', (e) => {
    try {
      const ver = JSON.parse(e.data || '{}');
      state.config = { ...(state.config || {}), appVersion: ver };
      renderAppVersionPill(ver);
      if (ver?.updateAvailable) {
        showAppToast(`Update v${ver.latestVersion} is available! Click the Version badge to update.`);
      }
    } catch {}
  });
  events.addEventListener('app_updated', (e) => {
    try {
      const ver = JSON.parse(e.data || '{}');
      state.config = { ...(state.config || {}), appVersion: ver };
      renderAppVersionPill(ver);
    } catch {}
  });
  events.addEventListener('mobile_features_updated', (e) => {
    try {
      const payload = JSON.parse(e.data || '{}');
      const flags = payload.mobileFeatures || {};
      const isOwnUpdate =
        (payload.accountId && state.currentAdmin?.id && payload.accountId === state.currentAdmin.id) ||
        (!payload.accountId && (!state.currentAdmin?.shopQrToken || !payload.token || payload.token === state.currentAdmin.shopQrToken));
      if (isOwnUpdate && profFeaturePatchInFlight === 0) {
        if (state.currentAdmin) {
          state.currentAdmin.mobileFeatures = flags;
          localStorage.setItem('sk_desk_user', JSON.stringify(state.currentAdmin));
        }
        if (state.session) {
          state.session.mobileFeatures = flags;
          if (state.session.shop) state.session.shop.mobileFeatures = flags;
        }
        if (document.getElementById('profTabMobile')) {
          syncFeatureTogglesUI(
            '.prof-feature-toggle',
            'profMobilePreviewList',
            'profPreviewShopName',
            resolveDisplayShopName(state.currentAdmin?.shopName || state.config.shopName),
            flags
          );
        }
      }
      if (
        state.editingUserId &&
        payload.accountId === state.editingUserId &&
        adminFeaturePatchInFlight === 0 &&
        document.getElementById('tab-admin-user')?.classList.contains('active')
      ) {
        if (state.editingUserAccount) state.editingUserAccount.mobileFeatures = flags;
        syncFeatureTogglesUI(
          '.admin-feature-toggle',
          'adminUserMobilePreviewList',
          'adminUserPreviewShopName',
          resolveDisplayShopName(document.getElementById('editAccShopName')?.value.trim() || state.editingUserAccount?.shopName),
          flags
        );
      }
    } catch {}
  });
  events.addEventListener('account_updated', (e) => {
    try {
      const payload = JSON.parse(e.data || '{}');
      const acc = payload.account || payload;
      if (!acc?.id) return;
      const activeId = getActiveAuthAccountId();
      if ((activeId && acc.id === activeId) || (state.currentAdmin?.username && acc.username === state.currentAdmin.username)) {
        applyLiveAccountUpdate(acc, { reloadSession: true });
      }
      if (state.currentAdmin?.role === 'head_admin') {
        if (document.getElementById('profTabAccounts')?.classList.contains('active')) {
          loadAccounts();
        }
        if (document.getElementById('tab-admin-dashboard')?.classList.contains('active')) {
          openAdminDashboardView();
        }
        if (
          state.editingUserId &&
          acc.id === state.editingUserId &&
          adminFeaturePatchInFlight === 0 &&
          document.getElementById('tab-admin-user')?.classList.contains('active')
        ) {
          state.editingUserAccount = acc;
        }
      }
    } catch {}
  });
  events.addEventListener('qr_token_rotated', (e) => {
    try {
      const payload = JSON.parse(e.data || '{}');
      const activeId = getActiveAuthAccountId();
      const isOwn =
        (payload.accountId && activeId && payload.accountId === activeId) ||
        (payload.username && state.currentAdmin?.username && payload.username === state.currentAdmin.username);
      if (isOwn) {
        if (payload.account) {
          applyLiveAccountUpdate(payload.account, { reloadSession: true });
        } else {
          if (payload.token && state.currentAdmin) {
            state.currentAdmin.shopQrToken = payload.token;
            localStorage.setItem('sk_desk_user', JSON.stringify(state.currentAdmin));
          }
          loadSession().catch(() => {});
          showAppToast('Shop QR Code was updated by Head Admin.');
        }
      }
      if (
        state.currentAdmin?.role === 'head_admin' &&
        state.editingUserId &&
        payload.accountId === state.editingUserId &&
        document.getElementById('tab-admin-user')?.classList.contains('active')
      ) {
        openAdminUserDetailView(state.editingUserId);
      }
    } catch {}
  });
  events.addEventListener('session_rotated', () => {
    if (state.authToken) {
      loadSession().catch(() => {});
    }
  });
  events.addEventListener('account_deleted', (e) => {
    try {
      const payload = JSON.parse(e.data || '{}');
      const activeId = getActiveAuthAccountId();
      const isOwn =
        (payload.accountId && activeId && payload.accountId === activeId) ||
        (payload.username && state.currentAdmin?.username && payload.username === state.currentAdmin.username);
      if (isOwn) {
        forceAccountLogout('Your account has been removed by Head Admin.');
      }
      if (state.currentAdmin?.role === 'head_admin') {
        if (document.getElementById('profTabAccounts')?.classList.contains('active')) {
          loadAccounts();
        }
        if (document.getElementById('tab-admin-dashboard')?.classList.contains('active')) {
          openAdminDashboardView();
        }
        if (state.editingUserId && payload.accountId === state.editingUserId) {
          navigateToRoute('/profile');
        }
      }
    } catch {}
  });
  events.addEventListener('renewal_request_updated', (e) => {
    try {
      const payload = JSON.parse(e.data || '{}');
      if (state.currentAdmin?.role === 'head_admin') {
        if (payload.type === 'created') {
          showAppToast(`New UPI renewal confirmation from ${payload.request?.shopName || payload.request?.username || 'Shop'}`);
        }
        if (document.getElementById('tab-admin-dashboard')?.classList.contains('active')) {
          openAdminDashboardView();
        }
      }
      if (state.renewalToken && document.getElementById('premiumExpiredModal')?.classList.contains('open')) {
        document.getElementById('btnExpCheckStatus')?.click();
      }
    } catch {}
  });
}

// --- Tool 1: ID Card A4 Maker (with Interactive Cropper + Alignment + Live B&W/Color Preview) ---
const deskCrop = { img: null, side: 'front', rotation: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, dragging: false, sx: 0, sy: 0 };

function drawDeskIdCropCanvas() {
  const c = document.getElementById('deskIdCropCanvas');
  if (!deskCrop.img) return;
  const odd = deskCrop.rotation % 180 !== 0;
  const w = odd ? deskCrop.img.height : deskCrop.img.width;
  const h = odd ? deskCrop.img.width : deskCrop.img.height;
  const scale = Math.min(1, 460 / w);
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const ctx = c.getContext('2d');
  ctx.save();
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((deskCrop.rotation * Math.PI) / 180);
  ctx.drawImage(deskCrop.img, (-deskCrop.img.width * scale) / 2, (-deskCrop.img.height * scale) / 2, deskCrop.img.width * scale, deskCrop.img.height * scale);
  ctx.restore();

  const r = deskCrop.rect;
  const rx = r.x * c.width, ry = r.y * c.height, rw = r.w * c.width, rh = r.h * c.height;
  ctx.fillStyle = 'rgba(15,23,42,0.45)';
  ctx.fillRect(0, 0, c.width, ry);
  ctx.fillRect(0, ry + rh, c.width, c.height - ry - rh);
  ctx.fillRect(0, ry, rx, rh);
  ctx.fillRect(rx + rw, ry, c.width - rx - rw, rh);
  ctx.strokeStyle = '#0284c7';
  ctx.lineWidth = 2;
  ctx.strokeRect(rx, ry, rw, rh);
}

const dCropCanvas = document.getElementById('deskIdCropCanvas');
dCropCanvas.addEventListener('pointerdown', (e) => {
  const b = dCropCanvas.getBoundingClientRect();
  deskCrop.dragging = true;
  deskCrop.sx = Math.max(0, Math.min(1, (e.clientX - b.left) / b.width));
  deskCrop.sy = Math.max(0, Math.min(1, (e.clientY - b.top) / b.height));
});
dCropCanvas.addEventListener('pointermove', (e) => {
  if (!deskCrop.dragging) return;
  const b = dCropCanvas.getBoundingClientRect();
  const cx = Math.max(0, Math.min(1, (e.clientX - b.left) / b.width));
  const cy = Math.max(0, Math.min(1, (e.clientY - b.top) / b.height));
  deskCrop.rect = {
    x: Math.min(deskCrop.sx, cx),
    y: Math.min(deskCrop.sy, cy),
    w: Math.max(0.08, Math.abs(cx - deskCrop.sx)),
    h: Math.max(0.08, Math.abs(cy - deskCrop.sy)),
  };
  drawDeskIdCropCanvas();
});
window.addEventListener('pointerup', () => { deskCrop.dragging = false; });

function computeCenteredAspectRect(imgW, imgH, targetAspect = 35 / 45) {
  const srcAspect = imgW / Math.max(1, imgH);
  let w = 0.86;
  let h = 0.86;
  if (srcAspect > targetAspect) {
    h = 0.88;
    w = Math.min(0.94, (h * targetAspect) / srcAspect);
  } else {
    w = 0.88;
    h = Math.min(0.94, (w * srcAspect) / targetAspect);
  }
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

document.getElementById('btnRotateDeskIdCrop').addEventListener('click', () => {
  deskCrop.rotation = (deskCrop.rotation + 90) % 360;
  if (deskCrop.side === 'passport' && deskCrop.img) {
    const odd = deskCrop.rotation % 180 !== 0;
    const rw = odd ? deskCrop.img.height : deskCrop.img.width;
    const rh = odd ? deskCrop.img.width : deskCrop.img.height;
    deskCrop.rect = computeCenteredAspectRect(rw, rh, 35 / 45);
  } else {
    deskCrop.rect = { x: 0, y: 0, w: 1, h: 1 };
  }
  drawDeskIdCropCanvas();
});
document.getElementById('btnCancelIdCrop').addEventListener('click', () => {
  document.getElementById('idCropModal').classList.remove('open');
});
document.getElementById('btnApplyDeskIdCrop').addEventListener('click', () => {
  const odd = deskCrop.rotation % 180 !== 0;
  const w = odd ? deskCrop.img.height : deskCrop.img.width;
  const h = odd ? deskCrop.img.width : deskCrop.img.height;
  const full = document.createElement('canvas');
  full.width = w; full.height = h;
  const fctx = full.getContext('2d');
  fctx.translate(w / 2, h / 2);
  fctx.rotate((deskCrop.rotation * Math.PI) / 180);
  fctx.drawImage(deskCrop.img, -deskCrop.img.width / 2, -deskCrop.img.height / 2);

  const r = deskCrop.rect;
  const sx = Math.round(r.x * w), sy = Math.round(r.y * h);
  const sw = Math.max(10, Math.round(r.w * w)), sh = Math.max(10, Math.round(r.h * h));
  const out = document.createElement('canvas');
  out.width = sw; out.height = sh;
  out.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);

  const croppedImg = new Image();
  croppedImg.onload = () => {
    if (deskCrop.side === 'front') {
      state.idFrontImg = croppedImg;
      renderIdCardCanvas();
    } else if (deskCrop.side === 'back') {
      state.idBackImg = croppedImg;
      renderIdCardCanvas();
    } else if (deskCrop.side === 'passport') {
      state.passImg = croppedImg;
      renderPassportCanvas();
    }
    document.getElementById('idCropModal').classList.remove('open');
  };
  croppedImg.src = out.toDataURL('image/png');
});

function renderIdCardCanvas() {
  const canvas = document.getElementById('idCanvas');
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const enhance = document.getElementById('idEnhanceCheck').checked;
  const border = document.getElementById('idCutBorderCheck').checked;
  const isBw = document.getElementById('idColorMode').value === 'bw';
  const layout = document.getElementById('idLayoutMode')?.value || 'stacked';
  const fScale = Math.max(0.8, Math.min(1.75, (Number(document.getElementById('idFrontScaleSlider')?.value) || 125) / 100));
  const bScale = Math.max(0.8, Math.min(1.75, (Number(document.getElementById('idBackScaleSlider')?.value) || 125) / 100));
  const baseW = 506;
  const baseH = 319;
  let fw = Math.round(baseW * fScale), fh = Math.round(baseH * fScale);
  let bw = Math.round(baseW * bScale), bh = Math.round(baseH * bScale);

  const drawSlot = (img, x, y, w, h, label) => {
    if (img) {
      ctx.save();
      const filters = [];
      if (isBw) filters.push('grayscale(100%)');
      if (enhance) filters.push('contrast(1.12)', 'brightness(1.06)', 'saturate(1.05)');
      if (filters.length) ctx.filter = filters.join(' ');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x, y, w, h);
      const ratio = Math.min(w / img.width, h / img.height);
      const dw = img.width * ratio, dh = img.height * ratio;
      ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
      ctx.restore();
    } else {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 22px Inter, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, x + w / 2, y + h / 2);
    }

    if (border) {
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, w, h);
    }
  };

  if (layout === 'side') {
    const gap = 36;
    const maxCombined = canvas.width - 80 - gap;
    if (fw + bw > maxCombined) {
      const shrink = maxCombined / (fw + bw);
      fw = Math.round(fw * shrink); fh = Math.round(fh * shrink);
      bw = Math.round(bw * shrink); bh = Math.round(bh * shrink);
    }
    const startX = Math.round((canvas.width - (fw + bw + gap)) / 2);
    drawSlot(state.idFrontImg, startX, 180, fw, fh, `Front (${Math.round(fScale * 100)}%)`);
    drawSlot(state.idBackImg, startX + fw + gap, 180, bw, bh, `Back (${Math.round(bScale * 100)}%)`);
  } else {
    const maxH = canvas.height - 260;
    if (fh + bh > maxH) {
      const shrink = maxH / (fh + bh);
      fw = Math.round(fw * shrink); fh = Math.round(fh * shrink);
      bw = Math.round(bw * shrink); bh = Math.round(bh * shrink);
    }
    const fy = 120;
    const by = fy + fh + 70;
    drawSlot(state.idFrontImg, Math.round((canvas.width - fw) / 2), fy, fw, fh, `Front (${Math.round(fScale * 100)}%)`);
    drawSlot(state.idBackImg, Math.round((canvas.width - bw) / 2), by, bw, bh, `Back (${Math.round(bScale * 100)}%)`);
  }
}

document.getElementById('idFrontScaleSlider')?.addEventListener('input', (e) => {
  document.getElementById('idFrontScaleVal').textContent = `${e.target.value}%`;
  if (document.getElementById('idSyncScaleCheck')?.checked) {
    document.getElementById('idBackScaleSlider').value = e.target.value;
    document.getElementById('idBackScaleVal').textContent = `${e.target.value}%`;
  }
  renderIdCardCanvas();
});
document.getElementById('idBackScaleSlider')?.addEventListener('input', (e) => {
  document.getElementById('idBackScaleVal').textContent = `${e.target.value}%`;
  renderIdCardCanvas();
});
document.querySelectorAll('.id-scale-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.id-scale-preset').forEach((b) => b.classList.remove('btn-primary'));
    btn.classList.add('btn-primary');
    const val = btn.dataset.scale;
    document.getElementById('idFrontScaleSlider').value = val;
    document.getElementById('idBackScaleSlider').value = val;
    document.getElementById('idFrontScaleVal').textContent = `${val}%`;
    document.getElementById('idBackScaleVal').textContent = `${val}%`;
    renderIdCardCanvas();
  });
});

document.getElementById('idFrontInput').addEventListener('change', async (e) => {
  if (e.target.files?.[0]) {
    deskCrop.img = await loadImageFile(e.target.files[0]);
    deskCrop.side = 'front';
    deskCrop.rotation = 0;
    deskCrop.rect = { x: 0, y: 0, w: 1, h: 1 };
    document.getElementById('idCropTitle').textContent = 'Crop ID Card Front Side';
    drawDeskIdCropCanvas();
    document.getElementById('idCropModal').classList.add('open');
  }
});
document.getElementById('idBackInput').addEventListener('change', async (e) => {
  if (e.target.files?.[0]) {
    deskCrop.img = await loadImageFile(e.target.files[0]);
    deskCrop.side = 'back';
    deskCrop.rotation = 0;
    deskCrop.rect = { x: 0, y: 0, w: 1, h: 1 };
    document.getElementById('idCropTitle').textContent = 'Crop ID Card Back Side';
    drawDeskIdCropCanvas();
    document.getElementById('idCropModal').classList.add('open');
  }
});
document.getElementById('idEnhanceCheck').addEventListener('change', renderIdCardCanvas);
document.getElementById('idCutBorderCheck').addEventListener('change', renderIdCardCanvas);
document.getElementById('idColorMode').addEventListener('change', renderIdCardCanvas);
document.getElementById('idLayoutMode')?.addEventListener('change', renderIdCardCanvas);

document.getElementById('btnIdDownload').addEventListener('click', () => {
  const link = document.createElement('a');
  link.download = `id-card-a4-${Date.now()}.png`;
  link.href = document.getElementById('idCanvas').toDataURL('image/png');
  link.click();
});

document.getElementById('btnClosePreview').addEventListener('click', () => {
  document.getElementById('previewModal').classList.remove('open');
  document.getElementById('previewBody').innerHTML = '';
});

document.getElementById('btnIdSendQueue').addEventListener('click', () => {
  const copies = document.getElementById('idCopies').value;
  const colorMode = document.getElementById('idColorMode').value;
  document.getElementById('idCanvas').toBlob((blob) => {
    if (blob) sendBlobToQueue(blob, 'id-card-a4.png', colorMode, 'A4', copies, { toolType: 'idcard' });
  }, 'image/png');
});

// --- Tool 2: Passport Photo Sheet Maker ---
function getDesktopPassportCountInfo() {
  const selVal = document.getElementById('passCount')?.value || '8';
  const customEnabled = state.currentAdmin?.mobileFeatures?.custom_passport_count === true;
  if (selVal === 'custom' && customEnabled) {
    const raw = parseInt(document.getElementById('passCustomCount')?.value, 10) || 1;
    return { count: Math.max(1, Math.min(40, raw)), isCustom: true };
  }
  return { count: Math.max(1, Math.min(40, parseInt(selVal, 10) || 8)), isCustom: false };
}

function getPassportGridMetrics(sheet, count, canvasW, canvasH) {
  if (sheet === 'A4') {
    const cols = 5;
    const rows = Math.max(1, Math.ceil(count / cols));
    let photoW = 204;
    let photoH = Math.round((photoW * 4.5) / 3.5);
    let gap = 18;
    let startY = 50;
    if (rows > 6) {
      gap = 14;
      startY = 36;
      const maxH = Math.floor((canvasH - 72 - (rows - 1) * gap) / rows);
      photoH = Math.min(262, maxH);
      photoW = Math.round((photoH * 3.5) / 4.5);
    }
    const startX = (canvasW - (cols * photoW + (cols - 1) * gap)) / 2;
    return { cols, photoW, photoH, gap, startX, startY };
  }
  if (count <= 12) {
    const cols = 3;
    const photoW = 310;
    const photoH = Math.round((photoW * 4.5) / 3.5);
    const gap = 26;
    const startX = (canvasW - (cols * photoW + (cols - 1) * gap)) / 2;
    return { cols, photoW, photoH, gap, startX, startY: 80 };
  }
  const cols = count <= 20 ? 4 : 5;
  const rows = Math.max(1, Math.ceil(count / cols));
  const gap = 16;
  const startY = 44;
  const maxH = Math.floor((canvasH - 88 - (rows - 1) * gap) / rows);
  const maxW = Math.floor((canvasW - 88 - (cols - 1) * gap) / cols);
  const photoW = Math.min(maxW, Math.round((maxH * 3.5) / 4.5));
  const photoH = Math.round((photoW * 4.5) / 3.5);
  const startX = (canvasW - (cols * photoW + (cols - 1) * gap)) / 2;
  return { cols, photoW, photoH, gap, startX, startY };
}

function renderPassportCanvas() {
  const canvas = document.getElementById('passCanvas');
  const sheet = document.getElementById('passSheetSize').value;
  const { count } = getDesktopPassportCountInfo();
  const drawBorder = document.getElementById('passBorderCheck').checked;
  const isBw = document.getElementById('passColorMode').value === 'bw';
  const sendPassBtn = document.getElementById('btnPassSendQueue');
  if (sendPassBtn) sendPassBtn.textContent = `Send to Print Queue (${isBw ? 'B&W' : 'Color'})`;

  if (sheet === 'A4') {
    canvas.width = 1240;
    canvas.height = 1754;
  } else {
    canvas.width = 1200;
    canvas.height = 1800;
  }

  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const { cols, photoW, photoH, gap, startX, startY } = getPassportGridMetrics(sheet, count, canvas.width, canvas.height);

  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = startX + col * (photoW + gap);
    const y = startY + row * (photoH + gap);

    if (state.passImg) {
      const targetRatio = photoW / photoH;
      const srcRatio = state.passImg.width / state.passImg.height;
      let sx = 0,
        sy = 0,
        sw = state.passImg.width,
        sh = state.passImg.height;
      if (srcRatio > targetRatio) {
        sw = state.passImg.height * targetRatio;
        sx = (state.passImg.width - sw) / 2;
      } else {
        sh = state.passImg.width / targetRatio;
        sy = (state.passImg.height - sh) / 2;
      }
      if (isBw) { ctx.save(); ctx.filter = 'grayscale(100%)'; }
      ctx.drawImage(state.passImg, sx, sy, sw, sh, x, y, photoW, photoH);
      if (isBw) ctx.restore();
    } else {
      ctx.fillStyle = '#f1f5f9';
      ctx.fillRect(x, y, photoW, photoH);
    }

    if (drawBorder) {
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, photoW, photoH);
    }
  }
}

document.getElementById('passPhotoInput').addEventListener('change', async (e) => {
  if (e.target.files?.[0]) {
    const img = await loadImageFile(e.target.files[0]);
    deskCrop.img = img;
    deskCrop.side = 'passport';
    deskCrop.rotation = 0;
    deskCrop.rect = computeCenteredAspectRect(img.width, img.height, 35 / 45);
    document.getElementById('idCropTitle').textContent = 'Crop Passport Photo (3.5 x 4.5 cm)';
    drawDeskIdCropCanvas();
    document.getElementById('idCropModal').classList.add('open');
  }
});
document.getElementById('passSheetSize').addEventListener('change', renderPassportCanvas);
document.getElementById('passCount').addEventListener('change', () => {
  const wrap = document.getElementById('passCustomWrap');
  if (wrap) {
    wrap.style.display = document.getElementById('passCount').value === 'custom' ? 'block' : 'none';
  }
  renderPassportCanvas();
});
document.getElementById('passCustomCount')?.addEventListener('input', renderPassportCanvas);
document.getElementById('passCustomCount')?.addEventListener('change', renderPassportCanvas);
document.getElementById('passBorderCheck').addEventListener('change', renderPassportCanvas);
document.getElementById('passColorMode').addEventListener('change', renderPassportCanvas);

document.getElementById('btnPassDownload').addEventListener('click', () => {
  const link = document.createElement('a');
  link.download = `passport-sheet-${Date.now()}.png`;
  link.href = document.getElementById('passCanvas').toDataURL('image/png');
  link.click();
});

document.getElementById('btnPassSendQueue').addEventListener('click', () => {
  const sheet = document.getElementById('passSheetSize').value;
  const copies = document.getElementById('passCopies').value;
  const colorMode = document.getElementById('passColorMode').value;
  const { count, isCustom } = getDesktopPassportCountInfo();
  document.getElementById('passCanvas').toBlob((blob) => {
    if (blob) {
      sendBlobToQueue(blob, `passport-sheet-${sheet}.png`, colorMode, sheet, copies, {
        toolType: 'passport',
        passportCount: count,
        passportCustom: isCustom ? 'true' : 'false',
      });
    }
  }, 'image/png');
});

// --- Tool 3: Image to PDF & Compressor ---
document.getElementById('compressQuality').addEventListener('input', (e) => {
  document.getElementById('qualityVal').textContent = `${e.target.value}%`;
});

function renderDeskMarginPreview(marginMm, orientation) {
  const box = document.getElementById('deskPdfMarginPreview');
  if (!box) return;
  const m = Math.max(0, Math.min(20, parseFloat(marginMm) || 0));
  const isLand = (orientation || document.getElementById('pdfOrientation')?.value) === 'landscape';
  const padPx = m <= 0 ? 0 : Math.min(12, Math.max(3, Math.round(m * 0.95)));
  const printW = Math.round((isLand ? 297 : 210) - 2 * m);
  const printH = Math.round((isLand ? 210 : 297) - 2 * m);
  const sheetW = isLand ? 68 : 48;
  const sheetH = isLand ? 48 : 68;
  const orientLabel = isLand ? 'Landscape' : 'Portrait';
  const label = m <= 0
    ? `<span style="display:inline-block;background:#dcfce7;color:#15803d;font-weight:700;font-size:11px;padding:2px 8px;border-radius:999px;margin-bottom:4px;">No Margin (${orientLabel} Full A4)</span><div style="font-size:11.5px;color:#334155;">Document fills the entire ${orientLabel} A4 sheet (<strong>${isLand ? '297 &times; 210' : '210 &times; 297'} mm</strong>) with zero outer margin added.</div>`
    : `<span style="display:inline-block;background:#fef3c7;color:#92400e;font-weight:700;font-size:11px;padding:2px 8px;border-radius:999px;margin-bottom:4px;">${m}mm Margin (${orientLabel})</span><div style="font-size:11.5px;color:#334155;">Skips <strong>${m}mm</strong> on Top/Right/Left/Bottom. Printable area: <strong>${printW} &times; ${printH} mm</strong>.</div>`;
  box.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:9px 11px;">
      <div style="width:${sheetW}px;height:${sheetH}px;flex-shrink:0;background:${m > 0 ? '#fef3c7' : '#e0f2fe'};border:1.5px solid ${m > 0 ? '#f59e0b' : '#0284c7'};border-radius:4px;padding:${padPx}px;box-sizing:border-box;display:flex;transition:all 0.15s ease;">
        <div style="flex:1;background:${m > 0 ? '#dbeafe' : '#0284c7'};border:1px dashed ${m > 0 ? '#0284c7' : '#ffffff'};border-radius:2px;display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:800;color:${m > 0 ? '#0369a1' : '#ffffff'};text-align:center;line-height:1.1;">
          ${m <= 0 ? (isLand ? 'LAND<br/>A4' : 'FULL<br/>A4') : 'PRINT'}
        </div>
      </div>
      <div style="flex:1;min-width:0;">${label}</div>
    </div>
  `;
}
document.getElementById('pdfMarginMm')?.addEventListener('change', (e) => renderDeskMarginPreview(e.target.value));
document.getElementById('pdfOrientation')?.addEventListener('change', () => renderDeskMarginPreview(document.getElementById('pdfMarginMm')?.value || '0'));
renderDeskMarginPreview(document.getElementById('pdfMarginMm')?.value || '0');

document.getElementById('pdfImagesInput').addEventListener('change', (e) => {
  state.pdfImages = Array.from(e.target.files || []);
  document.getElementById('pdfImageCount').textContent = String(state.pdfImages.length);
  const list = document.getElementById('pdfPreviewList');

  if (!state.pdfImages.length) {
    list.innerHTML = '<div class="empty-state">Select images on the left to preview and convert to A4 PDF.</div>';
    return;
  }

  list.innerHTML = '';
  state.pdfImages.forEach((file, idx) => {
    const item = document.createElement('div');
    item.className = 'job-card';
    item.innerHTML = `
      <div class="job-main">
        <div class="job-thumb"><span>#${idx + 1}</span></div>
        <div class="job-meta">
          <h4>${escapeHtml(file.name)}</h4>
          <div class="job-tags"><span class="tag">${formatBytes(file.size)}</span></div>
        </div>
      </div>
    `;
    list.appendChild(item);
  });
});

async function buildCompressedPdfBytes() {
  if (!state.pdfImages.length) {
    alert('Please select at least one image first.');
    return null;
  }
  const { PDFDocument } = window.PDFLib;
  const pdfDoc = await PDFDocument.create();
  const quality = parseInt(document.getElementById('compressQuality').value, 10) / 100;

  for (const file of state.pdfImages) {
    const img = await loadImageFile(file);
    const canvas = document.createElement('canvas');
    const maxDim = 2000;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const jpgDataUrl = canvas.toDataURL('image/jpeg', quality);
    const jpgBytes = await fetch(jpgDataUrl).then((r) => r.arrayBuffer());
    const embedded = await pdfDoc.embedJpg(jpgBytes);

    const paperDimMap = {
      A4: [595.28, 841.89],
      Letter: [612, 792],
      Legal: [612, 1008],
      A5: [419.53, 595.28],
    };
    const selectedPaper = document.getElementById('pdfPaperSize')?.value || 'A4';
    const [baseW, baseH] = paperDimMap[selectedPaper] || paperDimMap.A4;
    const isLand = document.getElementById('pdfOrientation')?.value === 'landscape';
    const pgW = isLand ? baseH : baseW;
    const pgH = isLand ? baseW : baseH;
    const page = pdfDoc.addPage([pgW, pgH]);
    const marginMm = Math.max(0, Math.min(20, parseFloat(document.getElementById('pdfMarginMm')?.value || '0')));
    const margin = (marginMm / 25.4) * 72;
    const availW = pgW - margin * 2;
    const availH = pgH - margin * 2;
    const ratio = Math.min(availW / embedded.width, availH / embedded.height);
    const drawW = embedded.width * ratio;
    const drawH = embedded.height * ratio;
    page.drawImage(embedded, {
      x: (pgW - drawW) / 2,
      y: (pgH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
  }

  return pdfDoc.save();
}

document.getElementById('btnMakePdf').addEventListener('click', async () => {
  const pdfBytes = await buildCompressedPdfBytes();
  if (!pdfBytes) return;
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = `studykart-print-qr-${Date.now()}.pdf`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
});

document.getElementById('btnSendPdfQueue').addEventListener('click', async () => {
  const pdfBytes = await buildCompressedPdfBytes();
  if (!pdfBytes) return;
  const copies = document.getElementById('pdfCopies').value;
  const colorMode = document.getElementById('pdfColorMode').value;
  const paperSize = document.getElementById('pdfPaperSize').value;
  const orientation = document.getElementById('pdfOrientation')?.value || 'portrait';
  const pageMarginMm = document.getElementById('pdfMarginMm')?.value || '0';
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  await sendBlobToQueue(blob, `merged-${Date.now()}.pdf`, colorMode, paperSize, copies, {
    toolType: 'imgpdf',
    pageMarginMm,
    orientation,
  });
});

// --- Terminal Heartbeat, Global Broadcasts & Support Chat ---
function getOrCreateTerminalId() {
  let tid = localStorage.getItem('sk_terminal_id');
  if (!tid) {
    tid = `TERM-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    localStorage.setItem('sk_terminal_id', tid);
  }
  return tid;
}

async function sendTerminalHeartbeat() {
  if (!state.authToken || !state.currentAdmin) return;
  await apiFetch('/api/terminal/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      terminalId: getOrCreateTerminalId(),
      appVersion: state.config?.appVersion?.currentVersion || '1.0.0',
    }),
  });
}

function showBroadcastBanner(item) {
  if (!item) return;
  if (sessionStorage.getItem(`dismissed_bc_${item.id}`)) return;
  const banner = document.getElementById('globalBroadcastBanner');
  document.getElementById('bannerBroadcastTitle').textContent = item.title || 'System Notice';
  document.getElementById('bannerBroadcastMsg').textContent = item.message || '';
  banner.dataset.bcId = item.id;
  banner.classList.add('open');
}

document.getElementById('btnDismissBroadcast')?.addEventListener('click', () => {
  const banner = document.getElementById('globalBroadcastBanner');
  if (banner.dataset.bcId) sessionStorage.setItem(`dismissed_bc_${banner.dataset.bcId}`, '1');
  banner.classList.remove('open');
});

async function loadActiveBroadcasts() {
  if (!state.authToken) return;
  const res = await apiFetch('/api/broadcasts/active');
  if (!res.ok) return;
  const data = await res.json();
  if (data.broadcasts?.length) {
    showBroadcastBanner(data.broadcasts[0]);
  }
}

async function loadTerminalHeartbeats() {
  const res = await apiFetch('/api/admin/heartbeats');
  if (!res.ok) return;
  const data = await res.json();
  const tbody = document.getElementById('heartbeatsTableBody');
  if (!tbody) return;
  tbody.innerHTML = '';
  (data.heartbeats || []).forEach((h) => {
    const tr = document.createElement('tr');
    const onlineBadge = h.online
      ? '<span class="tag tag-printed">Online</span>'
      : '<span class="tag tag-rejected">Offline</span>';
    tr.innerHTML = `
      <td class="mono">${escapeHtml(h.terminalId)}</td>
      <td>${escapeHtml(h.shopName)}</td>
      <td class="mono">${escapeHtml(h.localIp || '-')}</td>
      <td class="mono">${escapeHtml(h.appVersion || '1.0.0')}</td>
      <td>${escapeHtml(h.activeQueueCount || 0)}</td>
      <td class="mono">${new Date(h.lastPingAt).toLocaleTimeString()}</td>
      <td>${onlineBadge}</td>
    `;
    tbody.appendChild(tr);
  });
}

async function loadBroadcastHistory() {
  const res = await apiFetch('/api/admin/broadcasts');
  if (!res.ok) return;
  const data = await res.json();
  const list = document.getElementById('broadcastHistoryList');
  if (!list) return;
  list.innerHTML =
    (data.broadcasts || [])
      .map(
        (b) => `<div style="padding:8px; border:1px solid var(--border); border-radius:8px; margin-bottom:6px; background:#F8FAFC;">
          <strong>${escapeHtml(b.title)}</strong> <span class="mono" style="color:#64748b; font-size:11px;">(${escapeHtml(b.targetScope)})</span>
          <div style="margin-top:2px; color:#334155;">${escapeHtml(b.message)}</div>
        </div>`
      )
      .join('') || '<div class="card-sub">No broadcasts sent yet.</div>';
}

async function openBroadcastAdminView() {
  document.querySelectorAll('.modal-backdrop.open').forEach((m) => {
    if (m.id !== 'desktopLoginGate') m.classList.remove('open');
  });
  showDashboardTab('broadcast');
  setTimeout(() => document.getElementById('broadcastTitle')?.focus(), 40);
  const accRes = await apiFetch('/api/admin/accounts');
  if (accRes.ok) {
    const accData = await accRes.json();
    const sel = document.getElementById('broadcastScope');
    if (sel) {
      sel.innerHTML = '<option value="all">All Connected Terminals</option>';
      (accData.accounts || []).forEach((a) => {
        const opt = document.createElement('option');
        opt.value = a.id;
        opt.textContent = `${a.shopName} (${a.username})`;
        sel.appendChild(opt);
      });
    }
  }
  await Promise.all([loadTerminalHeartbeats(), loadBroadcastHistory()]);
}

document.getElementById('btnRefreshHeartbeats')?.addEventListener('click', loadTerminalHeartbeats);

document.getElementById('btnSendBroadcast')?.addEventListener('click', async () => {
  const title = document.getElementById('broadcastTitle').value.trim();
  const message = document.getElementById('broadcastMsg').value.trim();
  const targetScope = document.getElementById('broadcastScope').value || 'all';
  const res = await apiFetch('/api/admin/broadcast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, message, targetScope }),
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to send broadcast');
  document.getElementById('broadcastTitle').value = '';
  document.getElementById('broadcastMsg').value = '';
  loadBroadcastHistory();
});

// --- Support Chat Logic (/support & /admin/support) ---
function statusPillClass(status) {
  if (status === 'resolved') return 'tag-printed';
  if (status === 'awaiting_reconfirm' || status === 'reopened') return 'tag-warning';
  if (status === 'in_progress') return 'tag-color';
  return '';
}

async function compressSupportScreenshot(file) {
  const img = await loadImageFile(file);
  const maxDim = 960;
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(40, Math.round(img.width * scale));
  canvas.height = Math.max(40, Math.round(img.height * scale));
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);

  for (const quality of [0.85, 0.7, 0.55, 0.4]) {
    const dataUrl = canvas.toDataURL('image/webp', quality);
    const bytes = Math.floor(((dataUrl.split(',')[1] || '').length * 3) / 4);
    if (bytes <= 300 * 1024) return dataUrl;
  }
  return canvas.toDataURL('image/jpeg', 0.5);
}

function renderChatMessages(containerEl, messages = []) {
  containerEl.innerHTML = '';
  messages.forEach((m) => {
    const div = document.createElement('div');
    div.className = `chat-bubble ${m.senderRole === 'head_admin' ? 'chat-bubble-admin' : 'chat-bubble-user'}`;
    const safeImg =
      m.attachmentData && /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(m.attachmentData)
        ? `<div style="margin-top:6px;"><img src="${m.attachmentData}" alt="Support attachment" style="max-width:240px; max-height:180px; border-radius:6px; cursor:pointer; border:1px solid rgba(15,23,42,0.18); display:block;" /></div>`
        : '';
    div.innerHTML = `<div>${escapeHtml(m.message)}</div>${safeImg}<div class="chat-meta">${
      m.senderRole === 'head_admin' ? 'Head Admin' : 'Shop User'
    } &bull; ${new Date(m.createdAt).toLocaleTimeString()}</div>`;
    const imgEl = div.querySelector('img');
    if (imgEl) {
      imgEl.addEventListener('click', () => {
        document.getElementById('previewTitle').textContent = 'Support Screenshot Attachment';
        document.getElementById('previewBody').innerHTML = `<img src="${m.attachmentData}" style="max-width:100%; max-height:68vh; border-radius:8px;" />`;
        document.getElementById('previewModal').classList.add('open');
      });
    }
    containerEl.appendChild(div);
  });
  containerEl.scrollTop = containerEl.scrollHeight;
}

async function loadUserSupportTickets(selectTicketId = null) {
  const res = await apiFetch('/api/support/tickets');
  if (!res.ok) return;
  const data = await res.json();
  const listEl = document.getElementById('userSupportList');
  listEl.innerHTML = '';
  (data.tickets || []).forEach((t) => {
    const item = document.createElement('div');
    item.className = `support-ticket-item ${state.activeUserTicketId === t.id ? 'active' : ''}`;
    item.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
        <span class="mono" style="font-weight:700; color:#0284C7; font-size:12px;">${escapeHtml(t.conversationNo)}</span>
        <span class="tag ${statusPillClass(t.status)}">${escapeHtml(t.status)}</span>
      </div>
      <div style="font-weight:600; font-size:13px;">${escapeHtml(t.subject)}</div>
      <div style="font-size:11px; color:#64748b; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(t.lastMessagePreview || '')}</div>
    `;
    item.addEventListener('click', () => openUserSupportTicketDetail(t.id));
    listEl.appendChild(item);
  });
  const targetId = selectTicketId || state.activeUserTicketId || data.tickets?.[0]?.id;
  if (targetId) await openUserSupportTicketDetail(targetId);
}

async function openUserSupportTicketDetail(ticketId) {
  state.activeUserTicketId = ticketId;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(ticketId)}`);
  if (!res.ok) return;
  const { ticket, messages } = await res.json();
  document.getElementById('userSupportEmpty').style.display = 'none';
  document.getElementById('userSupportChatWrap').style.display = 'block';
  document.getElementById('userTicketConvNo').textContent = ticket.conversationNo;
  document.getElementById('userTicketSubjectTitle').textContent = ticket.subject;
  const stTag = document.getElementById('userTicketStatusTag');
  stTag.textContent = ticket.status;
  stTag.className = `tag ${statusPillClass(ticket.status)}`;
  const isClosed = ticket.status === 'closed';
  document
    .getElementById('userReconfirmBanner')
    .classList.toggle('open', ticket.status === 'awaiting_reconfirm');
  const closedBanner = document.getElementById('userClosedBanner');
  if (closedBanner) closedBanner.style.display = isClosed ? 'flex' : 'none';
  const composerBar = document.getElementById('userSupportComposerBar');
  if (composerBar) composerBar.style.display = isClosed ? 'none' : 'flex';
  renderChatMessages(document.getElementById('userChatThread'), messages);
}

async function openUserSupportView() {
  showDashboardTab('support');
  await loadUserSupportTickets();
}

document.getElementById('btnNewSupportToggle')?.addEventListener('click', () => {
  const box = document.getElementById('newTicketBox');
  box.style.display = box.style.display === 'none' ? 'block' : 'none';
});

state.newTicketImageData = '';
state.userReplyImageData = '';
state.adminReplyImageData = '';

document.getElementById('newTicketImageInput')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  state.newTicketImageData = await compressSupportScreenshot(f);
  document.getElementById('newTicketImageStatus').textContent = `Attached: ${f.name}`;
  document.getElementById('btnClearNewTicketImg').style.display = 'inline-flex';
});

document.getElementById('btnClearNewTicketImg')?.addEventListener('click', () => {
  state.newTicketImageData = '';
  document.getElementById('newTicketImageInput').value = '';
  document.getElementById('newTicketImageStatus').textContent = 'No image attached';
  document.getElementById('btnClearNewTicketImg').style.display = 'none';
});

document.getElementById('userChatImageInput')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  state.userReplyImageData = await compressSupportScreenshot(f);
  document.getElementById('userReplyImgPreview').src = state.userReplyImageData;
  document.getElementById('userReplyImgBar').style.display = 'flex';
});

document.getElementById('btnClearUserReplyImg')?.addEventListener('click', () => {
  state.userReplyImageData = '';
  document.getElementById('userChatImageInput').value = '';
  document.getElementById('userReplyImgBar').style.display = 'none';
});

document.getElementById('btnCreateSupportTicket')?.addEventListener('click', async () => {
  const subject = document.getElementById('newTicketSubject').value.trim();
  const message = document.getElementById('newTicketMessage').value.trim();
  const res = await apiFetch('/api/support/tickets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject, message, attachmentData: state.newTicketImageData || '' }),
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Unable to create support ticket');
  document.getElementById('newTicketSubject').value = '';
  document.getElementById('newTicketMessage').value = '';
  document.getElementById('btnClearNewTicketImg')?.click();
  await loadUserSupportTickets(data.ticket.id);
});

document.getElementById('btnCopyUserConvNo')?.addEventListener('click', async () => {
  const txt = document.getElementById('userTicketConvNo').textContent;
  if (txt) await navigator.clipboard.writeText(txt);
});

document.getElementById('btnSendUserChatReply')?.addEventListener('click', async () => {
  const input = document.getElementById('userChatReplyInput');
  const message = input.value.trim();
  if ((!message && !state.userReplyImageData) || !state.activeUserTicketId) return;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(state.activeUserTicketId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, attachmentData: state.userReplyImageData || '' }),
  });
  if (res.ok) {
    input.value = '';
    document.getElementById('btnClearUserReplyImg')?.click();
    await loadUserSupportTickets(state.activeUserTicketId);
  }
});

document.getElementById('userChatReplyInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    document.getElementById('btnSendUserChatReply')?.click();
  }
});

document.getElementById('btnUserConfirmResolved')?.addEventListener('click', async () => {
  if (!state.activeUserTicketId) return;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(state.activeUserTicketId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'resolved' }),
  });
  if (res.ok) await loadUserSupportTickets(state.activeUserTicketId);
});

document.getElementById('btnUserReopenTicket')?.addEventListener('click', async () => {
  if (!state.activeUserTicketId) return;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(state.activeUserTicketId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'reopened' }),
  });
  if (res.ok) await loadUserSupportTickets(state.activeUserTicketId);
});

// Head Admin Support Inbox (/admin/support)
state.adminSupportFilter = 'all';
state.adminActiveTicketId = null;

async function loadAdminSupportInbox() {
  const q = document.getElementById('adminSupportSearch')?.value.trim() || '';
  const st = state.adminSupportFilter || 'all';
  const res = await apiFetch(`/api/support/tickets?status=${encodeURIComponent(st)}&search=${encodeURIComponent(q)}`);
  if (!res.ok) return;
  const data = await res.json();
  const tbody = document.getElementById('adminSupportTableBody');
  tbody.innerHTML = '';
  (data.tickets || []).forEach((t) => {
    const tr = document.createElement('tr');
    tr.className = 'clickable-row';
    tr.innerHTML = `
      <td class="mono" style="font-weight:700; color:#0284C7;">${escapeHtml(t.conversationNo)}</td>
      <td><strong>${escapeHtml(t.shopName)}</strong><div style="font-size:11px; color:#64748b;">${escapeHtml(t.username || '')}</div></td>
      <td><strong>${escapeHtml(t.subject)}</strong><div style="font-size:11px; color:#64748b;">${escapeHtml(t.lastMessagePreview || '')}</div></td>
      <td><span class="tag ${statusPillClass(t.status)}">${escapeHtml(t.status)}</span></td>
      <td class="mono">${new Date(t.updatedAt).toLocaleString()}</td>
      <td><button type="button" class="btn btn-sm btn-primary">Open Chat</button></td>
    `;
    tr.addEventListener('click', () => navigateToRoute(`/admin/support/${encodeURIComponent(t.id)}`));
    tbody.appendChild(tr);
  });
}

async function openAdminSupportDetail(ticketId) {
  state.adminActiveTicketId = ticketId;
  document.getElementById('adminInboxTableView').style.display = 'none';
  document.getElementById('adminSupportDetailView').style.display = 'block';
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(ticketId)}`);
  if (!res.ok) {
    navigateToRoute('/admin/support');
    return;
  }
  const { ticket, messages } = await res.json();
  document.getElementById('adminDetailConvNo').textContent = ticket.conversationNo;
  document.getElementById('adminDetailShopUser').textContent = `${ticket.shopName} (${ticket.username || 'shop'})`;
  document.getElementById('adminDetailSubject').textContent = ticket.subject;
  const stEl = document.getElementById('adminDetailStatusTag');
  stEl.textContent = ticket.status;
  stEl.className = `tag ${statusPillClass(ticket.status)}`;
  const isClosed = ticket.status === 'closed';
  const btnReconfirm = document.getElementById('btnAdminRequestReconfirm');
  const btnClose = document.getElementById('btnAdminCloseTicket');
  const btnReopen = document.getElementById('btnAdminReopenTicket');
  const closedNotice = document.getElementById('adminSupportClosedNotice');
  const adminComposer = document.getElementById('adminSupportComposerBar');
  if (btnReconfirm) btnReconfirm.style.display = isClosed ? 'none' : 'inline-flex';
  if (btnClose) btnClose.style.display = isClosed ? 'none' : 'inline-flex';
  if (btnReopen) {
    btnReopen.style.display = ['closed', 'resolved', 'awaiting_reconfirm'].includes(ticket.status)
      ? 'inline-flex'
      : 'none';
  }
  if (closedNotice) closedNotice.style.display = isClosed ? 'block' : 'none';
  if (adminComposer) adminComposer.style.display = isClosed ? 'none' : 'flex';
  renderChatMessages(document.getElementById('adminChatThread'), messages);
}

async function openAdminSupportInboxView(ticketId = null) {
  showDashboardTab('admin-support');
  if (ticketId) {
    await openAdminSupportDetail(ticketId);
  } else {
    state.adminActiveTicketId = null;
    document.getElementById('adminInboxTableView').style.display = 'block';
    document.getElementById('adminSupportDetailView').style.display = 'none';
    await loadAdminSupportInbox();
  }
}

document.getElementById('adminSupportSearch')?.addEventListener('input', loadAdminSupportInbox);
document.getElementById('btnRefreshAdminInbox')?.addEventListener('click', loadAdminSupportInbox);
document.getElementById('btnBackToAdminInbox')?.addEventListener('click', () => navigateToRoute('/admin/support'));
document.getElementById('btnCopyAdminConvNo')?.addEventListener('click', async () => {
  const txt = document.getElementById('adminDetailConvNo').textContent;
  if (txt) await navigator.clipboard.writeText(txt);
});

document.querySelectorAll('#adminSupportFilterPills .filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#adminSupportFilterPills .filter-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.adminSupportFilter = btn.dataset.filterStatus;
    loadAdminSupportInbox();
  });
});

document.getElementById('adminChatImageInput')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  state.adminReplyImageData = await compressSupportScreenshot(f);
  document.getElementById('adminReplyImgPreview').src = state.adminReplyImageData;
  document.getElementById('adminReplyImgBar').style.display = 'flex';
});

document.getElementById('btnClearAdminReplyImg')?.addEventListener('click', () => {
  state.adminReplyImageData = '';
  document.getElementById('adminChatImageInput').value = '';
  document.getElementById('adminReplyImgBar').style.display = 'none';
});

document.getElementById('btnSendAdminChatReply')?.addEventListener('click', async () => {
  const input = document.getElementById('adminChatReplyInput');
  const message = input.value.trim();
  if ((!message && !state.adminReplyImageData) || !state.adminActiveTicketId) return;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(state.adminActiveTicketId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, attachmentData: state.adminReplyImageData || '' }),
  });
  if (res.ok) {
    input.value = '';
    document.getElementById('btnClearAdminReplyImg')?.click();
    await openAdminSupportDetail(state.adminActiveTicketId);
  }
});

document.getElementById('adminChatReplyInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    document.getElementById('btnSendAdminChatReply')?.click();
  }
});

document.getElementById('btnAdminRequestReconfirm')?.addEventListener('click', async () => {
  if (!state.adminActiveTicketId) return;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(state.adminActiveTicketId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'awaiting_reconfirm' }),
  });
  if (res.ok) await openAdminSupportDetail(state.adminActiveTicketId);
});

document.getElementById('btnAdminCloseTicket')?.addEventListener('click', async () => {
  if (!state.adminActiveTicketId) return;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(state.adminActiveTicketId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'closed' }),
  });
  if (res.ok) {
    await openAdminSupportDetail(state.adminActiveTicketId);
    loadAdminSupportInbox();
  }
});

document.getElementById('btnAdminReopenTicket')?.addEventListener('click', async () => {
  if (!state.adminActiveTicketId) return;
  const res = await apiFetch(`/api/support/tickets/${encodeURIComponent(state.adminActiveTicketId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'reopened' }),
  });
  if (res.ok) {
    await openAdminSupportDetail(state.adminActiveTicketId);
    loadAdminSupportInbox();
  }
});

document.getElementById('btnUserNewTicketFromClosed')?.addEventListener('click', () => {
  const box = document.getElementById('newTicketBox');
  if (box) box.style.display = 'block';
  document.getElementById('newTicketSubject')?.focus();
});

// --- Theme & UI Controller ---
const DEFAULT_THEME = {
  colorMode: 'light',
  canvasBg: '#F8FAFC',
  primaryColor: '#0284C7',
  headerBg: '#0F172A',
  headerHeightPx: 62,
  baseFontSizePx: 14,
  fontFamily: 'Inter',
  cardRadiusPx: 12,
  showHeaderLogo: true,
  showHeaderSubtitle: true,
  showPrinterPill: true,
  loaderLabel: STUDYKART_BRAND_NAME,
};

function resolveEffectiveColorMode(mode) {
  if (mode === 'dark') return 'dark';
  if (mode === 'system') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

function readThemeControllerValues() {
  return {
    colorMode: document.getElementById('themeColorMode')?.value || DEFAULT_THEME.colorMode,
    canvasBg: document.getElementById('themeCanvasBg')?.value || DEFAULT_THEME.canvasBg,
    primaryColor: document.getElementById('themePrimaryColor')?.value || DEFAULT_THEME.primaryColor,
    headerBg: document.getElementById('themeHeaderBg')?.value || DEFAULT_THEME.headerBg,
    headerHeightPx: Number(document.getElementById('themeHeaderHeight')?.value || 62),
    baseFontSizePx: Number(document.getElementById('themeFontSize')?.value || 14),
    cardRadiusPx: Number(document.getElementById('themeCardRadius')?.value || 12),
    fontFamily: document.getElementById('themeFontFamily')?.value || 'Inter',
    loaderLabel: document.getElementById('themeLoaderLabel')?.value.trim() || DEFAULT_THEME.loaderLabel,
    showHeaderLogo: true,
    showHeaderSubtitle: true,
    showPrinterPill: document.getElementById('themeShowPrinterPill')?.checked !== false,
  };
}

function applyThemeConfig(theme = {}) {
  const t = { ...DEFAULT_THEME, ...(theme || {}), showHeaderLogo: true, showHeaderSubtitle: true };
  const root = document.documentElement;
  const effectiveMode = resolveEffectiveColorMode(t.colorMode);
  root.classList.toggle('sk-dark', effectiveMode === 'dark');
  root.setAttribute('data-theme', effectiveMode);
  root.style.setProperty('--bg', effectiveMode === 'dark' ? '#0b1120' : t.canvasBg);
  root.style.setProperty('--primary', t.primaryColor);
  root.style.setProperty('--surface-dark', t.headerBg);
  root.style.setProperty('--radius', `${t.cardRadiusPx}px`);
  document.body.style.background = effectiveMode === 'dark' ? '#0b1120' : t.canvasBg;
  if (document.getElementById('themeColorMode')) document.getElementById('themeColorMode').value = t.colorMode || 'light';
  document.querySelectorAll('#themeModeGroup .theme-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeMode === (t.colorMode || 'light'));
  });
  document.body.style.fontSize = `${t.baseFontSizePx}px`;
  document.body.style.fontFamily =
    t.fontFamily === 'Mono'
      ? "'JetBrains Mono', Consolas, monospace"
      : t.fontFamily === 'System'
      ? "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
      : "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

  const topbar = document.querySelector('.topbar');
  if (topbar) {
    topbar.style.minHeight = `${t.headerHeightPx}px`;
    topbar.style.background = t.headerBg;
  }
  const logoSlot = document.getElementById('topbarLogoSlot');
  if (logoSlot) logoSlot.style.display = 'flex';
  const subLabel = document.getElementById('topbarBrandSub');
  if (subLabel) subLabel.style.display = '';
  const printerPill = document.getElementById('printerStatusPill');
  if (printerPill) printerPill.style.display = t.showPrinterPill ? 'inline-flex' : 'none';
  const loaderEl = document.getElementById('deskLoginLoaderLabel');
  const resolvedLoaderLabel =
    !t.loaderLabel || t.loaderLabel === 'Loading StudyKart...' || t.loaderLabel === 'StudyKart'
      ? STUDYKART_BRAND_NAME
      : t.loaderLabel;
  if (loaderEl) loaderEl.textContent = resolvedLoaderLabel;

  // Sync Theme Controller form controls cleanly (without fighting active user input)
  if (document.getElementById('themeCanvasBg') && document.activeElement?.id !== 'themeCanvasBg') document.getElementById('themeCanvasBg').value = t.canvasBg;
  if (document.getElementById('themePrimaryColor') && document.activeElement?.id !== 'themePrimaryColor') document.getElementById('themePrimaryColor').value = t.primaryColor;
  if (document.getElementById('themeHeaderBg') && document.activeElement?.id !== 'themeHeaderBg') document.getElementById('themeHeaderBg').value = t.headerBg;
  if (document.getElementById('themeHeaderHeight')) {
    document.getElementById('themeHeaderHeight').value = String(t.headerHeightPx);
    document.getElementById('themeHeaderHeightVal').textContent = `${t.headerHeightPx}px`;
  }
  if (document.getElementById('themeFontSize')) {
    document.getElementById('themeFontSize').value = String(t.baseFontSizePx);
    document.getElementById('themeFontSizeVal').textContent = `${t.baseFontSizePx}px`;
  }
  if (document.getElementById('themeCardRadius')) {
    document.getElementById('themeCardRadius').value = String(t.cardRadiusPx);
    document.getElementById('themeCardRadiusVal').textContent = `${t.cardRadiusPx}px`;
  }
  if (document.getElementById('themeFontFamily')) document.getElementById('themeFontFamily').value = t.fontFamily;
  if (document.getElementById('themeLoaderLabel') && document.activeElement?.id !== 'themeLoaderLabel') document.getElementById('themeLoaderLabel').value = resolvedLoaderLabel;
  if (document.getElementById('themeShowPrinterPill')) document.getElementById('themeShowPrinterPill').checked = t.showPrinterPill;
}

let themeSaveTimer = null;
function saveThemeImmediately() {
  const nextTheme = readThemeControllerValues();
  applyThemeConfig(nextTheme);
  state.config = { ...(state.config || {}), theme: nextTheme };
  if (!state.authToken) return;
  clearTimeout(themeSaveTimer);
  themeSaveTimer = setTimeout(() => {
    persistConfig({ theme: nextTheme }).catch(() => {});
  }, 120);
}

document.querySelectorAll('#themeModeGroup .theme-mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.themeMode || 'light';
    const hidden = document.getElementById('themeColorMode');
    if (hidden) hidden.value = mode;
    saveThemeImmediately();
  });
});

if (window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const curMode = document.getElementById('themeColorMode')?.value || state.config?.theme?.colorMode || 'light';
    if (curMode === 'system') applyThemeConfig(readThemeControllerValues());
  });
}

[
  'themeCanvasBg',
  'themePrimaryColor',
  'themeHeaderBg',
  'themeHeaderHeight',
  'themeFontSize',
  'themeCardRadius',
  'themeFontFamily',
  'themeLoaderLabel',
  'themeShowPrinterPill',
].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => applyThemeConfig(readThemeControllerValues()));
  el.addEventListener('change', saveThemeImmediately);
});

document.getElementById('btnSaveThemeNow')?.addEventListener('click', async () => {
  const nextTheme = readThemeControllerValues();
  applyThemeConfig(nextTheme);
  if (state.authToken) {
    await persistConfig({ theme: nextTheme });
    showAppToast('Theme saved permanently across desktop & mobile.');
  }
});

document.getElementById('btnResetThemeDefaults')?.addEventListener('click', async () => {
  applyThemeConfig(DEFAULT_THEME);
  if (state.authToken) {
    await persistConfig({ theme: DEFAULT_THEME });
  }
  showAppToast('Theme reset to Slate & Cobalt defaults and saved.');
});

// --- Role-Scoped Quick Shortcuts Launcher (Alt+K) ---
function getRoleShortcuts() {
  const isAdmin = state.currentAdmin?.role === 'head_admin';
  const base = [
    { key: 'Alt+1', title: 'Incoming Print Queue', desc: 'View QR uploads & manage spool queue', act: () => navigateToRoute('/') },
    { key: 'Alt+2', title: 'ID Card A4 Maker', desc: 'Scale & align Front/Back ID cards on A4', act: () => { navigateToRoute('/'); showDashboardTab('idcard'); } },
    { key: 'Alt+3', title: 'Passport Photo Sheet', desc: 'Arrange 6, 8, or 12 photos on 4x6 / A4', act: () => { navigateToRoute('/'); showDashboardTab('passport'); } },
    { key: 'Alt+4', title: 'Img to PDF & Compressor', desc: 'Merge photos locally into compressed PDF', act: () => { navigateToRoute('/'); showDashboardTab('imgpdf'); } },
    { key: 'Alt+S', title: 'Support Chat Tracker', desc: 'Start or trace ticket ID (SK-SUP-...)', act: () => navigateToRoute('/support') },
    { key: 'Alt+P', title: 'Profile, Mobile & Theme', desc: 'Shop branding, QR reset, mobile toggles & theme', act: () => navigateToRoute('/profile') },
  ];
  if (isAdmin) {
    base.unshift(
      { key: 'Alt+D', title: 'Executive Dashboard', desc: 'Customers, revenue, upcoming due & expiry charts', act: () => navigateToRoute('/admin/dashboard') },
      { key: 'Alt+U', title: 'User Management', desc: 'Create shops, manage pricing & validity timelines', act: () => { navigateToRoute('/profile'); document.querySelector('[data-prof-tab="accounts"]')?.click(); } },
      { key: 'Alt+B', title: 'Global Broadcasts & Terminals', desc: 'Monitor 30s heartbeats & send global notices', act: () => navigateToRoute('/admin/broadcast') },
      { key: 'Alt+I', title: 'Head Admin Support Inbox', desc: 'View all shop tickets, reply & request confirm', act: () => navigateToRoute('/admin/support') }
    );
  }
  return base;
}

function renderShortcutsInto(containerId) {
  const grid = document.getElementById(containerId);
  if (!grid) return;
  grid.innerHTML = '';
  getRoleShortcuts().forEach((item) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'shortcut-card';
    card.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <strong style="font-size:13px; color:#0F172A;">${escapeHtml(item.title)}</strong>
        <span class="shortcut-key">${escapeHtml(item.key)}</span>
      </div>
      <div style="font-size:12px; color:#64748b;">${escapeHtml(item.desc)}</div>
    `;
    card.addEventListener('click', () => {
      document.getElementById('shortcutsModal')?.classList.remove('open');
      item.act();
    });
    grid.appendChild(card);
  });
}

function openShortcutsModal() {
  renderShortcutsInto('modalShortcutsGrid');
  document.getElementById('shortcutsModal')?.classList.add('open');
}

function renderAppVersionPill(verOverride) {
  const pill = document.getElementById('appVersionPill');
  const ver = verOverride || state.config?.appVersion || { currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false };
  const cur = ver.currentVersion || '1.0.0';
  const latest = ver.latestVersion || cur;
  const hasUpdate = Boolean(ver.updateAvailable && latest !== cur);
  if (pill) {
    pill.style.background = hasUpdate ? '#F59E0B' : '#0F172A';
    pill.style.color = hasUpdate ? '#0F172A' : '#FFFFFF';
    pill.textContent = hasUpdate ? `Update v${latest}` : `v${cur}`;
  }
  const curEl = document.getElementById('verModalCurrent');
  const latEl = document.getElementById('verModalLatest');
  if (curEl) curEl.textContent = `v${cur}`;
  if (latEl) latEl.textContent = `v${latest}`;
  const notesBox = document.getElementById('verModalNotesBox');
  const notesText = document.getElementById('verModalNotesText');
  if (notesBox && notesText) {
    if (ver.releaseNotes) {
      notesBox.style.display = 'block';
      notesText.textContent = ver.releaseNotes;
    } else {
      notesBox.style.display = 'none';
    }
  }
  const readyBox = document.getElementById('verUpdateReadyBox');
  const applyBtn = document.getElementById('btnApplyAppUpdate');
  const exeBtn = document.getElementById('btnDownloadInstallerExe');
  if (readyBox && applyBtn) {
    if (hasUpdate) {
      readyBox.style.display = 'block';
      applyBtn.textContent = `Update Now to v${latest}`;
      if (exeBtn) {
        if (ver.downloadUrl) {
          exeBtn.style.display = 'inline-flex';
          exeBtn.onclick = () => {
            if (window.electronAPI?.launchInstallerUpdate) {
              window.electronAPI.launchInstallerUpdate(ver.downloadUrl);
            } else {
              window.open(ver.downloadUrl, '_blank', 'noopener');
            }
          };
        } else {
          exeBtn.style.display = 'none';
        }
      }
    } else {
      readyBox.style.display = 'none';
    }
  }
  const pubBox = document.getElementById('verAdminPublishBox');
  if (pubBox) {
    const isAdmin = state.currentAdmin?.role === 'head_admin';
    pubBox.style.display = isAdmin ? 'block' : 'none';
    const verInp = document.getElementById('verPushVersionInput');
    if (isAdmin && verInp && document.activeElement !== verInp && !verInp.value) {
      const parts = String(latest).split('.').map((n) => parseInt(n, 10) || 0);
      verInp.value = `${parts[0] || 1}.${parts[1] || 0}.${(parts[2] || 0) + 1}`;
    }
  }
  const histEl = document.getElementById('verHistoryList');
  if (histEl) {
    const history = Array.isArray(ver.history) && ver.history.length
      ? ver.history
      : [{ version: cur, releaseNotes: 'Base Production Release', releasedAt: null }];
    histEl.innerHTML = history
      .map((item) => `
        <div style="background:#F8FAFC; border:1px solid var(--border); border-radius:8px; padding:8px 10px; font-size:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <strong class="mono" style="color:#0284C7;">v${escapeHtml(item.version)}</strong>
            <span style="font-size:11px; color:#64748b;">${item.releasedAt ? new Date(item.releasedAt).toLocaleString() : 'Active Build'}</span>
          </div>
          <div style="color:#334155; margin-top:3px;">${escapeHtml(item.releaseNotes || 'Update applied')}</div>
        </div>
      `)
      .join('');
  }
}

document.getElementById('btnApplyAppUpdate')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnApplyAppUpdate');
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Applying Update...';
  try {
    const res = await apiFetch('/api/app/apply-update', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      showAppToast(data.error || 'Failed to apply update.', true);
      btn.disabled = false;
      btn.textContent = prev;
      return;
    }
    if (data.config) {
      state.config = { ...state.config, ...data.config };
      applyConfigToControls();
    }
    renderAppVersionPill(data.appVersion);
    showAppToast(`Updated to v${data.appliedVersion}! Refreshing workspace...`);
    setTimeout(() => window.location.reload(), 900);
  } catch (err) {
    showAppToast(err?.message || 'Update failed.', true);
    btn.disabled = false;
    btn.textContent = prev;
  }
});

document.getElementById('btnPushVersionRelease')?.addEventListener('click', async () => {
  const targetVer = document.getElementById('verPushVersionInput')?.value.trim();
  const notes = document.getElementById('verPushNotesInput')?.value.trim() || '';
  const url = document.getElementById('verPushUrlInput')?.value.trim() || '';
  const res = await apiFetch('/api/admin/push-update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      latestAppVersion: targetVer || undefined,
      updateReleaseNotes: notes,
      updateDownloadUrl: url,
      theme: readThemeControllerValues(),
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    showAppToast(data.error || 'Failed to publish version update.', true);
    return;
  }
  state.config = { ...state.config, ...data.config };
  renderAppVersionPill(data.appVersion || state.config?.appVersion);
  showAppToast(`Pushed update v${(data.appVersion || state.config?.appVersion)?.latestVersion} to all users!`);
});

document.getElementById('btnOpenShortcuts')?.addEventListener('click', openShortcutsModal);
document.getElementById('btnDashViewAllShortcuts')?.addEventListener('click', openShortcutsModal);
document.getElementById('btnCloseShortcuts')?.addEventListener('click', () => {
  document.getElementById('shortcutsModal')?.classList.remove('open');
});

window.addEventListener('keydown', (e) => {
  if (isAccountSuspendedLocked() || !e.altKey || !state.currentAdmin) return;
  const k = e.key.toLowerCase();
  if (k === 'k') { e.preventDefault(); openShortcutsModal(); }
  else if (k === '1') { e.preventDefault(); navigateToRoute('/'); }
  else if (k === '2') { e.preventDefault(); navigateToRoute('/'); showDashboardTab('idcard'); }
  else if (k === '3') { e.preventDefault(); navigateToRoute('/'); showDashboardTab('passport'); }
  else if (k === '4') { e.preventDefault(); navigateToRoute('/'); showDashboardTab('imgpdf'); }
  else if (k === 's') { e.preventDefault(); navigateToRoute('/support'); }
  else if (k === 'p') { e.preventDefault(); navigateToRoute('/profile'); }
  else if (k === 'd' && state.currentAdmin.role === 'head_admin') { e.preventDefault(); navigateToRoute('/admin/dashboard'); }
  else if (k === 'b' && state.currentAdmin.role === 'head_admin') { e.preventDefault(); navigateToRoute('/admin/broadcast'); }
  else if (k === 'i' && state.currentAdmin.role === 'head_admin') { e.preventDefault(); navigateToRoute('/admin/support'); }
  else if (k === 'u' && state.currentAdmin.role === 'head_admin') { e.preventDefault(); navigateToRoute('/profile'); document.querySelector('[data-prof-tab="accounts"]')?.click(); }
});

// --- Head Admin Executive Dashboard (/admin/dashboard) ---
function drawAdminRevenueChart(stats) {
  const c = document.getElementById('adminRevenueChart');
  if (!c) return;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, c.width, c.height);

  const items = [
    { label: 'Plan Payments', value: Number(stats.subscriptionPaidInr || 0), color: '#0284C7' },
    { label: 'Print Revenue', value: Number(stats.printRevenueInr || 0), color: '#16A34A' },
    { label: 'Upcoming Due', value: Number(stats.totalUpcomingBalanceInr || 0), color: '#D97706' },
  ];
  const maxVal = Math.max(100, ...items.map((i) => i.value));
  const barW = 92;
  const gap = 54;
  const startX = 56;
  const baseY = 175;
  const maxBarH = 120;

  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(30, baseY);
  ctx.lineTo(c.width - 20, baseY);
  ctx.stroke();

  items.forEach((item, idx) => {
    const x = startX + idx * (barW + gap);
    const h = Math.max(6, Math.round((item.value / maxVal) * maxBarH));
    const y = baseY - h;
    ctx.fillStyle = item.color;
    ctx.beginPath();
    ctx.roundRect(x, y, barW, h, 6);
    ctx.fill();

    ctx.fillStyle = '#0F172A';
    ctx.font = '700 13px JetBrains Mono, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`₹${item.value}`, x + barW / 2, y - 8);

    ctx.fillStyle = '#475569';
    ctx.font = '600 12px Inter, sans-serif';
    ctx.fillText(item.label, x + barW / 2, baseY + 20);
  });
}

function drawAdminExpiryChart(stats) {
  const c = document.getElementById('adminExpiryChart');
  if (!c) return;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, c.width, c.height);

  const healthy = Math.max(
    0,
    (stats.activeCustomers || 0) - (stats.expiringSoonCount || 0)
  );
  const rows = [
    { label: 'Active (> 7d left)', count: healthy, color: '#16A34A' },
    { label: 'Expiring Soon (<= 7d)', count: stats.expiringSoonCount || 0, color: '#D97706' },
    { label: 'Expired Validity', count: stats.expiredCustomers || 0, color: '#DC2626' },
    { label: 'Suspended / Blocked', count: stats.suspendedCustomers || 0, color: '#64748B' },
  ];
  const maxC = Math.max(1, ...rows.map((r) => r.count));
  const barMaxW = 240;

  rows.forEach((r, idx) => {
    const y = 26 + idx * 46;
    ctx.fillStyle = '#0F172A';
    ctx.font = '600 12px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(r.label, 16, y + 18);

    ctx.fillStyle = '#F1F5F9';
    ctx.fillRect(195, y + 4, barMaxW, 20);

    const w = Math.max(r.count > 0 ? 12 : 0, Math.round((r.count / maxC) * barMaxW));
    ctx.fillStyle = r.color;
    ctx.fillRect(195, y + 4, w, 20);

    ctx.fillStyle = '#0F172A';
    ctx.font = '700 12px JetBrains Mono, monospace';
    ctx.fillText(String(r.count), 446, y + 18);
  });
}

async function openAdminDashboardView() {
  showDashboardTab('admin-dashboard');
  const res = await apiFetch('/api/admin/dashboard');
  if (!res.ok) return;
  const stats = await res.json();

  document.getElementById('admStatCustomers').textContent = String(stats.totalCustomers || 0);
  document.getElementById('admStatActive').textContent = String(stats.activeCustomers || 0);
  document.getElementById('admStatPaid').textContent = `₹${stats.totalPaymentReceivedInr || 0}`;
  document.getElementById('admStatUpcoming').textContent = `₹${stats.totalUpcomingBalanceInr || 0}`;
  document.getElementById('admStatExpiring').textContent = String(stats.expiringSoonCount || 0);

  drawAdminRevenueChart(stats);
  drawAdminExpiryChart(stats);

  // Load Manual UPI Payment Confirmations & Date Extensions
  const reqBody = document.getElementById('admRenewalRequestsBody');
  const reqBadge = document.getElementById('admRenewalPendingBadge');
  if (reqBody) {
    const reqRes = await apiFetch('/api/admin/renewal-requests');
    const reqData = reqRes.ok ? await reqRes.json() : { requests: [] };
    const list = reqData.requests || [];
    const pendingCount = list.filter((r) => r.status === 'pending').length;
    if (reqBadge) reqBadge.textContent = `${pendingCount} Pending`;
    reqBody.innerHTML = '';
    if (!list.length) {
      reqBody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:#64748b;">No manual UPI payment confirmations submitted yet.</td></tr>';
    } else {
      list.forEach((reqItem) => {
        const tr = document.createElement('tr');
        const stCls = reqItem.status === 'approved' ? 'tag-printed' : reqItem.status === 'rejected' ? 'tag-rejected' : 'tag-warning';
        tr.innerHTML = `
          <td><strong>${escapeHtml(resolveDisplayShopName(reqItem.shopName))}</strong><div style="font-size:11px; color:#64748b;">${escapeHtml(reqItem.username)}</div></td>
          <td class="mono">&#8377;${reqItem.amountInr || 499}</td>
          <td class="mono">${escapeHtml(reqItem.utrRef || '-')}</td>
          <td style="font-size:11px; color:#64748b;">${new Date(reqItem.createdAt).toLocaleString()}</td>
          <td><span class="tag ${stCls}">${escapeHtml(reqItem.status)}</span></td>
          <td>
            ${
              reqItem.status === 'pending'
                ? `<div style="display:flex; gap:6px; align-items:center;">
                     <select class="btn-sm" id="extDays-${escapeHtml(reqItem.id)}" style="height:30px; padding:0 6px; border:1px solid var(--border); border-radius:6px;">
                       <option value="30" selected>+30 Days</option>
                       <option value="60">+60 Days</option>
                       <option value="90">+90 Days</option>
                       <option value="180">+180 Days</option>
                       <option value="365">+365 Days</option>
                     </select>
                     <button type="button" class="btn btn-sm btn-success" data-req-approve="${escapeHtml(reqItem.id)}">Confirm &amp; Extend</button>
                     <button type="button" class="btn btn-sm btn-danger" data-req-reject="${escapeHtml(reqItem.id)}">Reject</button>
                   </div>`
                : `<span style="font-size:11px; color:#64748b;">${reqItem.status === 'approved' ? `+${reqItem.renewalDays || 30}d Extended` : 'Rejected'}</span>`
            }
          </td>
        `;
        tr.querySelector('[data-req-approve]')?.addEventListener('click', async () => {
          const days = Number(document.getElementById(`extDays-${reqItem.id}`)?.value || 30);
          const rr = await apiFetch(`/api/admin/renewal-requests/${encodeURIComponent(reqItem.id)}/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'approve', extendDays: days }),
          });
          if (rr.ok) {
            showAppToast(`Approved & extended ${reqItem.shopName || reqItem.username} by +${days} days.`);
            openAdminDashboardView();
          }
        });
        tr.querySelector('[data-req-reject]')?.addEventListener('click', async () => {
          await apiFetch(`/api/admin/renewal-requests/${encodeURIComponent(reqItem.id)}/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'reject' }),
          });
          openAdminDashboardView();
        });
        reqBody.appendChild(tr);
      });
    }
  }

  const expTbody = document.getElementById('admExpiringTableBody');
  expTbody.innerHTML = '';
  if (!stats.expiringSoonList?.length) {
    expTbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:#64748b;">No subscriptions expiring within 14 days.</td></tr>';
  } else {
    stats.expiringSoonList.forEach((acc) => {
      const tr = document.createElement('tr');
      const daysBadge = acc.isExpired
        ? '<span class="tag tag-rejected">Expired</span>'
        : `<span class="tag tag-warning">${acc.daysLeft}d left</span>`;
      tr.innerHTML = `
        <td><strong>${escapeHtml(acc.shopName)}</strong><div style="font-size:11px; color:#64748b;">${escapeHtml(acc.username)}</div></td>
        <td class="mono">${new Date(acc.validUntil).toLocaleDateString()}</td>
        <td>${daysBadge}</td>
        <td class="mono">&#8377;${acc.upcomingBalanceInr || 0}</td>
        <td><span class="tag ${acc.status === 'active' ? 'tag-printed' : 'tag-rejected'}">${escapeHtml(acc.status)}</span></td>
        <td style="display:flex; gap:6px;">
          <button type="button" class="btn btn-sm" data-dash-renew="${escapeHtml(acc.id)}">+30d Renew</button>
          <button type="button" class="btn btn-sm btn-primary" data-dash-open="${escapeHtml(acc.id)}">Manage</button>
        </td>
      `;
      tr.querySelector('[data-dash-renew]')?.addEventListener('click', async () => {
        await apiFetch(`/api/admin/accounts/${encodeURIComponent(acc.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addDays: 30, status: 'active' }),
        });
        openAdminDashboardView();
      });
      tr.querySelector('[data-dash-open]')?.addEventListener('click', () => {
        navigateToRoute(`/admin/users/${encodeURIComponent(acc.id)}`);
      });
      expTbody.appendChild(tr);
    });
  }

  const ledTbody = document.getElementById('admLedgerTableBody');
  ledTbody.innerHTML = '';
  if (!stats.customers?.length) {
    ledTbody.innerHTML = '<tr><td colspan="7" style="text-align:center; color:#64748b;">No customer accounts created yet.</td></tr>';
  } else {
    stats.customers.forEach((acc) => {
      const tr = document.createElement('tr');
      tr.className = 'clickable-row';
      tr.innerHTML = `
        <td><strong>${escapeHtml(acc.shopName)}</strong><div style="font-size:11px; color:#64748b;">${escapeHtml(acc.username)}</div></td>
        <td class="mono">&#8377;${acc.planFeeInr || 0}</td>
        <td class="mono" style="color:#16A34A; font-weight:700;">&#8377;${acc.paidAmountInr || 0}</td>
        <td class="mono" style="color:${acc.upcomingBalanceInr > 0 ? '#D97706' : '#64748b'}; font-weight:700;">&#8377;${acc.upcomingBalanceInr || 0}</td>
        <td class="mono">${new Date(acc.validUntil).toLocaleDateString()}</td>
        <td><span class="tag ${acc.status === 'active' ? 'tag-printed' : 'tag-rejected'}">${escapeHtml(acc.status)}</span></td>
        <td><button type="button" class="btn btn-sm btn-primary">Manage</button></td>
      `;
      tr.addEventListener('click', () => navigateToRoute(`/admin/users/${encodeURIComponent(acc.id)}`));
      ledTbody.appendChild(tr);
    });
  }
}

document.getElementById('btnRefreshAdminDashboard')?.addEventListener('click', openAdminDashboardView);
document.getElementById('btnDashCreateUser')?.addEventListener('click', () => {
  navigateToRoute('/profile');
  document.querySelector('[data-prof-tab="accounts"]')?.click();
});

// --- Init (Strictly Verify Live Account Validity Before Unlocking Workspace) ---
let profileSyncInFlight = false;
async function syncLiveAccountProfile() {
  if (!state.authToken || profileSyncInFlight || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return;
  }
  profileSyncInFlight = true;
  try {
    const res = await apiFetch('/api/profile');
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    const acc = data?.account;
    if (!acc) return;
    if (
      isAccountSuspendedLocked() ||
      acc.status !== 'active' ||
      (acc.validUntil && new Date(acc.validUntil).getTime() <= Date.now()) ||
      JSON.stringify(state.currentAdmin || {}) !== JSON.stringify(acc)
    ) {
      await applyLiveAccountUpdate(acc, { reloadSession: true });
    }
  } catch {
    // Keep persistent login intact on transient offline / network errors
  } finally {
    profileSyncInFlight = false;
  }
}

(async () => {
  try {
    state.authToken = localStorage.getItem('sk_auth_token') || sessionStorage.getItem('sk_auth_token') || '';
    if (state.authToken) {
      localStorage.setItem('sk_auth_token', state.authToken);
      try {
        const profRes = await apiFetch('/api/profile');
        if (profRes.ok) {
          const profData = await profRes.json();
          const acc = profData?.account;
          if (acc) {
            if (acc.status !== 'active') {
              showAccountSuspendedLock(SUSPENDED_LOCK_MSG);
            } else if (new Date(acc.validUntil).getTime() <= Date.now()) {
              forceAccountLogout('Account premium has expired. Please sign in to renew your subscription.', { isExpired: true });
            } else {
              hideAccountSuspendedLock();
              localStorage.setItem('sk_desk_user', JSON.stringify(acc));
              applyDesktopRbac(acc);
              document.getElementById('desktopLoginGate').classList.remove('open');
            }
          }
        } else if (profRes.status >= 500) {
          const cachedUser = JSON.parse(localStorage.getItem('sk_desk_user') || 'null');
          if (cachedUser && cachedUser.status === 'active') {
            applyDesktopRbac(cachedUser);
            document.getElementById('desktopLoginGate').classList.remove('open');
          }
        }
      } catch {
        const cachedUser = JSON.parse(localStorage.getItem('sk_desk_user') || 'null');
        if (cachedUser && cachedUser.status === 'active') {
          applyDesktopRbac(cachedUser);
          document.getElementById('desktopLoginGate').classList.remove('open');
        }
      }
    }
  } catch {}

  reconnectEvents();
  await loadPrinters();
  await loadSession();
  renderAppVersionPill(state.config?.appVersion);
  if (state.config?.theme) applyThemeConfig(state.config.theme);
  if (state.authToken) {
    await loadJobs();
    sendTerminalHeartbeat().catch(() => {});
    loadActiveBroadcasts().catch(() => {});
  }
  if (state.currentAdmin?.role === 'head_admin' && window.location.pathname === '/') {
    navigateToRoute('/admin/dashboard', { replace: true });
  } else {
    handleRoute();
  }
  renderIdCardCanvas();
  renderPassportCanvas();
  setInterval(loadPrinters, 4000);
  setInterval(() => {
    syncLiveAccountProfile().catch(() => {});
  }, 10000);
  setInterval(() => {
    if (state.authToken) sendTerminalHeartbeat().catch(() => {});
  }, 30000);
  setInterval(() => {
    fetch('/api/admin/pull-update', { method: 'POST' }).catch(() => {});
  }, 30000);
})();

document.getElementById('userSupportSearch')?.addEventListener('input', (e) => {
  const q = String(e.target.value || '').trim().toLowerCase();
  document.querySelectorAll('#userSupportList > *').forEach((item) => {
    const txt = (item.textContent || '').toLowerCase();
    item.style.display = !q || txt.includes(q) ? '' : 'none';
  });
});

// --- Incoming Order Notification Bell & Web Audio API "Tun-Tun" Sound Alert ---
const SOUND_ALERT_STORAGE_KEY = 'sk_sound_alert_enabled';
let skAudioCtx = null;

function ensureAudioCtxUnlocked() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!skAudioCtx) skAudioCtx = new AudioCtx();
    if (skAudioCtx.state === 'suspended') {
      skAudioCtx.resume().catch(() => {});
    }
    return skAudioCtx;
  } catch {
    return null;
  }
}

['pointerdown', 'keydown'].forEach((evt) => {
  window.addEventListener(evt, () => {
    ensureAudioCtxUnlocked();
  }, { once: true, passive: true });
});

function getSoundAlertEnabled() {
  try {
    return localStorage.getItem(SOUND_ALERT_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function syncSoundAlertUi(enabled) {
  const bellBtn = document.getElementById('btnSoundAlertBell');
  const settingsToggle = document.getElementById('profSoundAlertToggle');
  if (bellBtn) {
    bellBtn.classList.toggle('active', Boolean(enabled));
    bellBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    bellBtn.title = `Incoming Order Sound Alert (Tun-Tun Bell): ${enabled ? 'ON' : 'OFF'}`;
  }
  if (settingsToggle) {
    settingsToggle.checked = Boolean(enabled);
  }
}

function setSoundAlertEnabled(enabled, { playPreview = false } = {}) {
  const next = Boolean(enabled);
  try {
    localStorage.setItem(SOUND_ALERT_STORAGE_KEY, next ? 'true' : 'false');
  } catch {}
  syncSoundAlertUi(next);
  if (next && playPreview) {
    playTunTunAlert();
  }
}

const alertedSoundJobIds = new Set();
let lastSoundAlertAt = 0;

function playTunTunAlert(jobId = null) {
  if (!getSoundAlertEnabled()) return;
  if (jobId) {
    if (alertedSoundJobIds.has(jobId)) return;
    alertedSoundJobIds.add(jobId);
  }
  const nowMs = Date.now();
  if (nowMs - lastSoundAlertAt < 400) return;
  lastSoundAlertAt = nowMs;
  const ctx = ensureAudioCtxUnlocked();
  if (!ctx) return;
  try {
    const now = ctx.currentTime;
    const notes = [
      { freq: 1046.5, start: now, duration: 0.15 },        // C6 ("Tun")
      { freq: 1318.5, start: now + 0.16, duration: 0.16 }, // E6 ("Tun")
    ];
    notes.forEach(({ freq, start, duration }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.22, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration + 0.02);
    });
  } catch {}
}

document.getElementById('btnSoundAlertBell')?.addEventListener('click', () => {
  const next = !getSoundAlertEnabled();
  setSoundAlertEnabled(next, { playPreview: next });
});

document.getElementById('profSoundAlertToggle')?.addEventListener('change', (e) => {
  const next = Boolean(e.target.checked);
  setSoundAlertEnabled(next, { playPreview: next });
});

syncSoundAlertUi(getSoundAlertEnabled());
