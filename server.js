const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { PDFDocument } = require('pdf-lib');
const { createGatewayRouter, fetchWithRetry } = require('./gateway-proxy');

const BASE_PKG_VERSION = (() => {
  try {
    return require('./package.json').version || '1.0.0';
  } catch {
    return '1.0.0';
  }
})();
const DEFAULT_BRAND_NAME = 'StudyKart Print QR';

function compareSemver(a = '1.0.0', b = '1.0.0') {
  const pa = String(a).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function bumpPatchVersion(v = '1.0.0') {
  const parts = String(v).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  return `${parts[0] || 1}.${parts[1] || 0}.${(parts[2] || 0) + 1}`;
}

function getAppVersionInfo(cfg = {}) {
  const currentVersion = cfg.installedAppVersion || BASE_PKG_VERSION;
  const latestVersion = cfg.latestAppVersion || currentVersion;
  return {
    currentVersion,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    releaseNotes: cfg.updateReleaseNotes || '',
    downloadUrl: cfg.updateDownloadUrl || '',
    releasedAt: cfg.updateReleasedAt || null,
    history: Array.isArray(cfg.versionHistory) ? cfg.versionHistory.slice(0, 25) : [],
  };
}

/**
 * Verifies Razorpay Checkout HMAC-SHA256 signature.
 */
function verifyRazorpaySignature(orderId, paymentId, signature, secret) {
  if (!orderId || !paymentId || !signature || !secret) return false;
  const expected = crypto
    .createHmac('sha256', String(secret))
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Formats Razorpay API order creation errors with actionable IP/key guidance.
 */
function formatRazorpayOrderError(statusCode, orderData) {
  const desc = String(orderData?.error?.description || '').trim();
  if (statusCode === 401 || statusCode === 403 || /access denied|authentication|forbidden|ip/i.test(desc)) {
    const label = desc || `HTTP ${statusCode}`;
    return `Razorpay (${label}): Allow this device/server's current Public IP in Razorpay IP Whitelist (or disable strict IP restriction), verify Key ID & Key Secret match, and confirm Live KYC is active.`;
  }
  return desc || 'Failed to create Razorpay order';
}

/**
 * Counts selected pages for a job (PDF page count filtered by pageRange, or 1 for images).
 */
async function countJobPages(filePath, mimeType, pageRange = 'all') {
  if (mimeType !== 'application/pdf') return 1;
  try {
    const bytes = fs.readFileSync(filePath);
    const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const total = pdf.getPageCount();
    const range = String(pageRange || 'all').trim().toLowerCase();
    if (!range || range === 'all') return Math.max(1, total);

    const selected = new Set();
    for (const part of range.split(',')) {
      const m = part.trim().match(/^(\d+)(?:-(\d+))?$/);
      if (m) {
        const a = parseInt(m[1], 10);
        const b = m[2] ? parseInt(m[2], 10) : a;
        for (let p = Math.min(a, b); p <= Math.max(a, b); p++) {
          if (p >= 1 && p <= total) selected.add(p);
        }
      }
    }
    return selected.size > 0 ? selected.size : Math.max(1, total);
  } catch {
    return 1;
  }
}

/**
 * Calculates total job price in INR from config rates.
 */
function calculateJobAmountInr(
  { colorMode, copies, pageCount, toolType, passportCount, duplex = false },
  cfg = {}
) {
  const qty = Math.max(1, Number(copies) || 1);
  const pages = Math.max(1, Number(pageCount) || 1);
  if (toolType === 'idcard') {
    const rate = Number(cfg.rateSpecialSheet ?? 20);
    return Math.round(rate * qty * 100) / 100;
  }
  if (toolType === 'passport') {
    const pCount = Math.max(1, Math.min(40, Number(passportCount) || 8));
    const rate =
      pCount === 6
        ? Number(cfg.ratePassport6 ?? 30)
        : pCount === 8
        ? Number(cfg.ratePassport8 ?? 40)
        : pCount === 12
        ? Number(cfg.ratePassport12 ?? 50)
        : Math.max(10, Math.round((Number(cfg.ratePassport6 ?? 30) / 6) * pCount));
    return Math.round(rate * qty * 100) / 100;
  }
  if (toolType === 'nup') {
    const sheets = duplex ? Math.ceil(pages / 2) : pages;
    const perSheet =
      colorMode === 'color'
        ? Number(cfg.rateColorPerPage ?? 10)
        : duplex
        ? Number(cfg.rateDuplexPerPage ?? cfg.rateBwPerPage ?? 2)
        : Number(cfg.rateBwPerPage ?? 2);
    return Math.round(perSheet * sheets * qty * 100) / 100;
  }
  const perPage =
    colorMode === 'color'
      ? Number(cfg.rateColorPerPage ?? 10)
      : Number(cfg.rateBwPerPage ?? 2);
  return Math.round(perPage * pages * qty * 100) / 100;
}

function sanitizeText(str, maxLen = 200) {
  return String(str ?? '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

const PERSISTENT_SESSION_MAX_AGE = 10 * 365 * 24 * 3600;

function createJwt(payload, secret, expiresInSeconds = null) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims =
    typeof expiresInSeconds === 'number' && expiresInSeconds > 0
      ? { ...payload, iat: now, exp: now + expiresInSeconds }
      : { ...payload, iat: now };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Strips sensitive secret keys before sending config to public/mobile endpoints.
 */
function resolveBrandDisplayName(name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean || clean === 'StudyKart' || clean === 'Study Card Print') return DEFAULT_BRAND_NAME;
  return clean;
}

function sanitizePublicConfig(cfg = {}) {
  const themeObj =
    cfg.theme && typeof cfg.theme === 'object'
      ? {
          ...cfg.theme,
          loaderLabel:
            !cfg.theme.loaderLabel ||
            cfg.theme.loaderLabel === 'Loading StudyKart...' ||
            cfg.theme.loaderLabel === 'StudyKart'
              ? DEFAULT_BRAND_NAME
              : cfg.theme.loaderLabel,
          showHeaderLogo: true,
          showHeaderSubtitle: true,
        }
      : undefined;
  return {
    setupCompleted: Boolean(cfg.setupCompleted),
    connectionMode: cfg.connectionMode || 'usb',
    autoPrint: Boolean(cfg.autoPrint),
    autoDelete: cfg.autoDelete !== false,
    bwPrinter: cfg.bwPrinter || '',
    colorPrinter: cfg.colorPrinter || '',
    shopName: resolveBrandDisplayName(cfg.shopName),
    brandName: DEFAULT_BRAND_NAME,
    qrTagline: cfg.qrTagline || 'Scan & Print Instantly • Fast, Private & Auto-Deleted',
    paymentMode: cfg.paymentMode || 'off',
    razorpayKeyId: cfg.razorpayKeyId || '',
    hasRazorpaySecret: Boolean(cfg.razorpayKeySecret),
    upiId: cfg.upiId || '',
    duplex: cfg.defaultDuplex === true,
    defaultDuplex: cfg.defaultDuplex === true,
    requireAccountLogin: Boolean(cfg.requireAccountLogin),
    hasSupabase: Boolean(cfg.supabaseUrl && cfg.supabaseServiceKey),
    supabaseAutoConfigured: Boolean(
      (process.env.SUPABASE_URL || cfg.supabaseUrl) &&
        (process.env.SUPABASE_SERVICE_ROLE_KEY || cfg.supabaseServiceKey)
    ),
    rateBwPerPage: Number(cfg.rateBwPerPage ?? 2),
    rateColorPerPage: Number(cfg.rateColorPerPage ?? 10),
    rateSpecialSheet: Number(cfg.rateSpecialSheet ?? 20),
    ratePassport6: Number(cfg.ratePassport6 ?? 30),
    ratePassport8: Number(cfg.ratePassport8 ?? 40),
    ratePassport12: Number(cfg.ratePassport12 ?? 50),
    adminSupportPhone: cfg.adminSupportPhone || '7835894055',
    adminSupportWhatsapp: cfg.adminSupportWhatsapp || '7835894055',
    adminSupportEmail: cfg.adminSupportEmail || 'rajan88711@gmail.com',
    adminSupportUpi: cfg.adminSupportUpi || '',
    adminRenewalNote:
      cfg.adminRenewalNote || 'Contact Head Admin to pay your renewal fee and reactivate your account.',
    subscriptionMonthlyFeeInr: Number(cfg.subscriptionMonthlyFeeInr ?? 499),
    subscriptionRenewalDays: Math.max(1, parseInt(cfg.subscriptionRenewalDays, 10) || 30),
    subscriptionRazorpayEnabled: Boolean(
      cfg.subscriptionRazorpayEnabled && cfg.subscriptionRazorpayKeyId && cfg.subscriptionRazorpayKeySecret
    ),
    subscriptionRazorpayKeyId: cfg.subscriptionRazorpayKeyId || '',
    appVersion: getAppVersionInfo(cfg),
    theme: themeObj,
  };
}

/**
 * Returns the preferred local IPv4 address for mobile QR uploads over Wi-Fi / hotspot.
 */
function getLocalLanIp() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (iface.address.startsWith('169.254.')) continue; // Skip APIPA link-local
      let score = 0;
      const lowerName = name.toLowerCase();
      if (lowerName.includes('wi-fi') || lowerName.includes('wifi') || lowerName.includes('wlan')) {
        score += 20;
      }
      if (iface.address.startsWith('192.168.')) score += 10;
      else if (iface.address.startsWith('10.')) score += 8;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(iface.address)) score += 6;
      candidates.push({ address: iface.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address || '127.0.0.1';
}

/**
 * Verifies uploaded file magic bytes match the declared PDF or image MIME type.
 */
function verifyUploadedFile(filePath, mimeType) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const bytesRead = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    if (bytesRead < 4) return false;

    if (mimeType === 'application/pdf') {
      return buf.subarray(0, bytesRead).toString('ascii').includes('%PDF-');
    }
    if (mimeType === 'image/png') {
      return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    }
    if (mimeType === 'image/jpeg') {
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    }
    if (mimeType === 'image/gif') {
      const hdr = buf.subarray(0, 4).toString('ascii');
      return hdr === 'GIF8';
    }
    if (mimeType === 'image/webp') {
      return (
        bytesRead >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Creates the local Express server for QR scan-to-print, job queue, and print tools.
 */
function createPrintServer({
  uploadDir,
  port = 0,
  autoDeleteDefault = true,
  onJobAdded = null,
  getAppConfig = null,
  getPrinters = null,
  updateAppConfig = null,
  accessStore = null,
} = {}) {
  const resolvedUploadDir = uploadDir || path.join(os.tmpdir(), 'nearbyprint-uploads');
  fs.mkdirSync(resolvedUploadDir, { recursive: true });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'studykart-print',
      mode: getPrinters ? 'desktop' : 'cloud',
      version: getAppVersionInfo(getAppConfig ? getAppConfig() : {}).currentVersion,
      timestamp: new Date().toISOString(),
    });
  });
  const existingJwtSecret = (getAppConfig && getAppConfig()?.jwtSecret) || process.env.JWT_SECRET;
  const runtimeJwtSecret = existingJwtSecret || crypto.randomBytes(32).toString('hex');
  if (!existingJwtSecret && updateAppConfig) {
    try {
      Promise.resolve(updateAppConfig({ jwtSecret: runtimeJwtSecret })).catch(() => {});
    } catch {}
  }

  function getJwtSecret() {
    return (getAppConfig && getAppConfig()?.jwtSecret) || process.env.JWT_SECRET || runtimeJwtSecret;
  }

  // Helmet-style security headers + CORS
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://checkout.razorpay.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://api.razorpay.com https://*.supabase.co; frame-src https://api.razorpay.com https://checkout.razorpay.com;"
    );
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const gateway = createGatewayRouter({
    accessStore,
    getAppConfig,
    formatRazorpayOrderError,
    onWebhookPrintTrigger: (trigger) => {
      if (!trigger?.jobId) return;
      const targetJob = jobs.get(trigger.jobId);
      if (targetJob && targetJob.paymentStatus !== 'paid') {
        targetJob.paymentStatus = 'paid';
        targetJob.paymentId = trigger.paymentId || targetJob.paymentId;
        targetJob.status = 'pending';
        const serialized = serializeJob(targetJob);
        broadcast('job_updated', serialized);
        if (onJobAdded) {
          setImmediate(() => onJobAdded(serialized));
        }
      }
    },
  });
  app.use('/api/gateway', gateway.router);

  app.use(express.json({ limit: '25mb' }));

  const ACCOUNT_SCOPED_CONFIG_KEYS = new Set([
    'setupCompleted',
    'shopName',
    'qrTagline',
    'rateBwPerPage',
    'rateColorPerPage',
    'rateSpecialSheet',
    'ratePassport6',
    'ratePassport8',
    'ratePassport12',
    'defaultDuplex',
    'autoPrint',
    'autoDelete',
    'connectionMode',
    'bwPrinter',
    'colorPrinter',
    'paymentMode',
    'upiId',
    'razorpayKeyId',
    'razorpayKeySecret',
    'theme',
  ]);

  const NEUTRAL_ACCOUNT_DEFAULTS = {
    setupCompleted: true,
    qrTagline: 'Scan & Print Instantly • Fast, Private & Auto-Deleted',
    rateBwPerPage: 2,
    rateColorPerPage: 10,
    rateSpecialSheet: 20,
    ratePassport6: 30,
    ratePassport8: 40,
    ratePassport12: 50,
    defaultDuplex: false,
    autoPrint: true,
    autoDelete: true,
    connectionMode: 'usb',
    bwPrinter: '',
    colorPrinter: '',
    paymentMode: 'off',
    upiId: '',
    razorpayKeyId: '',
    razorpayKeySecret: '',
    theme: {
      primaryColor: '#0284c7',
      headerBg: '#0f172a',
      canvasBg: '#f8fafc',
      fontFamily: 'Inter',
      baseFontSizePx: 14,
      cardRadiusPx: 10,
      headerHeightPx: 64,
      pageMarginMm: 0,
      logoUrl: '',
      loaderLabel: DEFAULT_BRAND_NAME,
      showHeaderLogo: true,
      showHeaderSubtitle: true,
      showPrinterPill: true,
    },
  };

  function resolveEffectiveConfig(baseCfg = {}, account = null) {
    if (!account) return { ...(baseCfg || {}) };
    const accSettings = account.settings && typeof account.settings === 'object' ? account.settings : {};
    const mergedTheme = {
      ...NEUTRAL_ACCOUNT_DEFAULTS.theme,
      ...(accSettings.theme && typeof accSettings.theme === 'object' ? accSettings.theme : {}),
      showHeaderLogo: true,
      showHeaderSubtitle: true,
    };
    return {
      ...(baseCfg || {}),
      ...NEUTRAL_ACCOUNT_DEFAULTS,
      ...accSettings,
      shopName: resolveBrandDisplayName(accSettings.shopName || account.shopName),
      shopLogo: account.shopLogo || '',
      rateBwPerPage: Number(
        accSettings.rateBwPerPage ?? account.rateBw ?? NEUTRAL_ACCOUNT_DEFAULTS.rateBwPerPage
      ),
      rateColorPerPage: Number(
        accSettings.rateColorPerPage ?? account.rateColor ?? NEUTRAL_ACCOUNT_DEFAULTS.rateColorPerPage
      ),
      rateDuplexPerPage: Number(account.rateDuplex ?? 1.5),
      theme: mergedTheme,
    };
  }

  // Extract and verify authenticated account (JWT via Bearer header, query param for SSE, or HttpOnly cookie)
  function extractJwtSubject(req) {
    if (!accessStore) return null;
    const authHeader = String(req.headers.authorization || '');
    const cookies = parseCookies(req.headers.cookie || '');
    const queryToken = req.query?.authToken ? String(req.query.authToken).trim() : '';
    const rawToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : queryToken || cookies.sk_token || '';
    if (!rawToken) return null;
    const decoded = verifyJwt(rawToken, getJwtSecret());
    if (!decoded?.sub || decoded.purpose === 'subscription_renewal') return null;
    return String(decoded.sub);
  }

  function resolveAuthForReq(req) {
    const sub = req.authTokenSub !== undefined ? req.authTokenSub : extractJwtSubject(req);
    req.authTokenSub = sub || null;
    if (!sub || !accessStore) {
      req.authAccount = null;
      req.authBlockedError = null;
      req.authExpired = false;
      req.authDeleted = false;
      return;
    }
    const liveAcc = accessStore.getAccountById(sub);
    if (!liveAcc) {
      req.authAccount = null;
      req.authBlockedError = null;
      req.authExpired = false;
      req.authDeleted = true;
      return;
    }
    if (liveAcc.status !== 'active') {
      req.authAccount = null;
      req.authBlockedError = 'Your account has been suspended. Please contact admin.';
      req.authExpired = false;
      req.authDeleted = false;
      return;
    }
    if (new Date(liveAcc.validUntil).getTime() <= Date.now()) {
      req.authAccount = null;
      req.authBlockedError = 'Account premium has expired. Please renew your subscription.';
      req.authExpired = true;
      req.authDeleted = false;
      return;
    }
    req.authAccount = liveAcc;
    req.authBlockedError = null;
    req.authExpired = false;
    req.authDeleted = false;
  }

  app.use((req, _res, next) => {
    resolveAuthForReq(req);
    next();
  });

  function requireAuth(requiredRole = null) {
    return async (req, res, next) => {
      if (req.authTokenSub && accessStore?.pullAccountsFromSupabase) {
        const existing = accessStore.getAccountById(req.authTokenSub);
        const ttlMs = req._forceAccountSync ? 0 : 5000;
        await syncAccountsAndBroadcast({
          username: existing?.username || null,
          ttlMs,
        }).catch(() => {});
        resolveAuthForReq(req);
      }
      if (req.authBlockedError) {
        return res.status(403).json({
          error: req.authBlockedError,
          expired: Boolean(req.authExpired),
          blocked: !req.authExpired,
        });
      }
      if (req.authDeleted) {
        return res.status(401).json({
          error: 'Account was deleted or no longer exists. Contact Head Admin.',
          deleted: true,
        });
      }
      if (!req.authAccount) {
        return res.status(401).json({ error: 'Authentication required. Please sign in.' });
      }
      if (requiredRole && req.authAccount.role !== requiredRole) {
        return res.status(403).json({ error: 'Forbidden: insufficient role permissions.' });
      }
      next();
    };
  }

  // Brute-force login protection (max 8 failed attempts / 10 min per IP)
  const loginAttempts = new Map();
  function checkLoginRate(ip) {
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (!rec || rec.resetAt <= now) return { allowed: true };
    if (rec.count >= 8) {
      return { allowed: false, retrySec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
    }
    return { allowed: true };
  }
  function noteLoginFail(ip) {
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (!rec || rec.resetAt <= now) {
      loginAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    } else {
      rec.count += 1;
    }
  }
  function clearLoginFail(ip) {
    loginAttempts.delete(ip);
  }

  let sessionToken = crypto.randomBytes(4).toString('hex');
  const internalPrintKey = crypto.randomBytes(16).toString('hex');
  let autoDelete = autoDeleteDefault;
  const jobs = new Map();
  const sseClients = new Map();

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, resolvedUploadDir),
    filename: (_req, file, cb) => {
      const safeExt = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '');
      const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      cb(null, `${id}${safeExt}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = [
        'application/pdf',
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
        'image/gif',
      ];
      const ext = path.extname(file.originalname || '').toLowerCase();
      const allowedExts = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.gif'];
      if (allowed.includes(file.mimetype) || allowedExts.includes(ext)) {
        cb(null, true);
      } else {
        cb(new Error('Unsupported file type. Upload PDF, JPG, PNG, or WebP.'));
      }
    },
  });

  const TARGETED_ACCOUNT_EVENTS = new Set([
    'config_updated',
    'mobile_features_updated',
    'account_updated',
    'qr_token_rotated',
    'account_deleted',
    'session_rotated',
  ]);

  function broadcast(event, data) {
    let outgoing = data;
    const targetAccountId = TARGETED_ACCOUNT_EVENTS.has(event)
      ? data?._targetAccountId || data?.accountId || null
      : null;
    if (outgoing && typeof outgoing === 'object' && '_targetAccountId' in outgoing) {
      const { _targetAccountId, ...rest } = outgoing;
      outgoing = rest;
    }
    const payload = `event: ${event}\ndata: ${JSON.stringify(outgoing)}\n\n`;
    const isJobEvent = event === 'job_added' || event === 'job_updated' || event === 'job_removed';
    let ownerId = data?.ownerAccountId || null;
    if (event === 'job_removed' && data?.id && ownerId === null) {
      ownerId = data.ownerAccountId || null;
    }
    for (const [res, meta] of sseClients.entries()) {
      if (isJobEvent) {
        if (meta.suspended) continue;
        if (ownerId) {
          if (meta.accountId !== ownerId && meta.portalAccountId !== ownerId) continue;
        } else if (meta.accountId) {
          continue;
        }
      } else if (targetAccountId) {
        const isTarget = meta.accountId === targetAccountId || meta.portalAccountId === targetAccountId;
        const isHeadAdminWatcher =
          meta.role === 'head_admin' &&
          event !== 'config_updated' &&
          event !== 'session_rotated';
        if (!isTarget && !isHeadAdminWatcher) continue;
      }
      res.write(payload);
    }
  }

  function broadcastAccountChanges(updatedAcc, prevAcc = null, flags = {}) {
    if (!updatedAcc?.id) return;
    broadcast('account_updated', {
      accountId: updatedAcc.id,
      username: updatedAcc.username,
      account: updatedAcc,
      token: updatedAcc.shopQrToken,
    });
    const mfChanged =
      flags.mobileFeatures ||
      (prevAcc && JSON.stringify(prevAcc.mobileFeatures || {}) !== JSON.stringify(updatedAcc.mobileFeatures || {}));
    if (mfChanged) {
      broadcast('mobile_features_updated', {
        accountId: updatedAcc.id,
        username: updatedAcc.username,
        token: updatedAcc.shopQrToken,
        mobileFeatures: updatedAcc.mobileFeatures,
      });
    }
    const qrChanged = flags.qrRotated || (prevAcc && prevAcc.shopQrToken !== updatedAcc.shopQrToken);
    if (qrChanged) {
      broadcast('qr_token_rotated', {
        accountId: updatedAcc.id,
        username: updatedAcc.username,
        account: updatedAcc,
        token: updatedAcc.shopQrToken,
      });
      broadcast('session_rotated', {
        _targetAccountId: updatedAcc.id,
        token: updatedAcc.shopQrToken,
      });
    }
    const settingsChanged =
      flags.settingsChanged ||
      (prevAcc &&
        (prevAcc.shopName !== updatedAcc.shopName ||
          prevAcc.rateBw !== updatedAcc.rateBw ||
          prevAcc.rateColor !== updatedAcc.rateColor ||
          prevAcc.rateDuplex !== updatedAcc.rateDuplex ||
          JSON.stringify(prevAcc.settings || {}) !== JSON.stringify(updatedAcc.settings || {})));
    if (settingsChanged) {
      const rawCfg = getAppConfig ? getAppConfig() : { autoDelete };
      const publicCfg = sanitizePublicConfig(resolveEffectiveConfig(rawCfg, updatedAcc));
      broadcast('config_updated', { ...publicCfg, _targetAccountId: updatedAcc.id });
    }
  }

  function broadcastAccountDeleted(deletedAcc) {
    if (!deletedAcc?.id) return;
    broadcast('account_deleted', {
      accountId: deletedAcc.id,
      username: deletedAcc.username,
      account: deletedAcc,
      token: deletedAcc.shopQrToken,
    });
  }

  let lastFullAccountPullAt = 0;
  const lastUserAccountPullAt = new Map();

  async function syncAccountsAndBroadcast({ force = false, username = null, ttlMs = 5000 } = {}) {
    if (!accessStore?.pullAccountsFromSupabase) return { ok: false, skipped: true };
    const cleanUser = username ? String(username).trim().toLowerCase() : '';
    const now = Date.now();
    if (!force && ttlMs > 0) {
      const lastPull = cleanUser
        ? Math.max(lastFullAccountPullAt, lastUserAccountPullAt.get(cleanUser) || 0)
        : lastFullAccountPullAt;
      if (now - lastPull < ttlMs) {
        return { ok: true, cached: true };
      }
    }
    const res = await Promise.race([
      accessStore.pullAccountsFromSupabase({ username: cleanUser || null }),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), 2000)),
    ]).catch((err) => ({ ok: false, error: err?.message || 'Pull failed' }));
    if (res?.ok) {
      const doneAt = Date.now();
      if (cleanUser) lastUserAccountPullAt.set(cleanUser, doneAt);
      else lastFullAccountPullAt = doneAt;
      for (const delAcc of res.deletedAccounts || []) {
        broadcastAccountDeleted(delAcc);
      }
      for (const entry of res.changedAccounts || []) {
        broadcastAccountChanges(entry.after, entry.before);
      }
    }
    if (accessStore?.pullSupportTicketsFromSupabase) {
      const supRes = await Promise.race([
        accessStore.pullSupportTicketsFromSupabase(),
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), 2000)),
      ]).catch(() => ({ ok: false }));
      if (supRes?.ok && supRes?.changed) {
        broadcast('support_updated', { synced: true });
      }
    }
    return res;
  }

  function safeDeleteFile(filePath) {
    if (!filePath) return false;
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        return true;
      }
    } catch {
      // Ignore cleanup errors on locked files
    }
    return false;
  }

  function serializeJob(job) {
    return {
      id: job.id,
      originalName: job.originalName,
      mimeType: job.mimeType,
      sizeBytes: job.sizeBytes,
      colorMode: job.colorMode,
      duplex: job.duplex !== false,
      copies: job.copies,
      paperSize: job.paperSize,
      orientation: job.orientation || 'portrait',
      pageRange: job.pageRange || 'all',
      pageMarginMm: Number(job.pageMarginMm ?? 0),
      pageCount: job.pageCount || 1,
      toolType: job.toolType || 'document',
      amountInr: job.amountInr || 0,
      paymentStatus: job.paymentStatus || 'not_required',
      paymentId: job.paymentId || null,
      accountUsername: job.accountUsername || null,
      customerName: job.customerName,
      notes: job.notes,
      status: job.status,
      errorMessage: job.errorMessage || null,
      verified: Boolean(job.verified),
      createdAt: job.createdAt,
      purgedAt: job.purgedAt || null,
      fileDeleted: job.fileDeleted,
      ownerAccountId: job.ownerAccountId || null,
      previewUrl: job.fileDeleted ? null : `/api/jobs/${job.id}/file`,
    };
  }

  function updateJobStatus(id, nextStatus, errorMessage = null) {
    const job = jobs.get(id);
    if (!job) return null;

    job.status = nextStatus;
    job.errorMessage = errorMessage;

    const rawCfg = getAppConfig ? getAppConfig() : { autoDelete };
    const cfg = resolveEffectiveConfig(rawCfg, job.ownerAccountId && accessStore ? accessStore.getAccountById(job.ownerAccountId) : null);
    const effectiveAutoDelete = cfg.autoDelete !== undefined ? cfg.autoDelete : autoDelete;
    if ((nextStatus === 'printed' || nextStatus === 'rejected' || nextStatus === 'error') && effectiveAutoDelete) {
      const deleted = safeDeleteFile(job.filePath) || !fs.existsSync(job.filePath);
      if (deleted && !job.purgedAt) {
        job.purgedAt = new Date().toISOString();
      }
      job.fileDeleted = deleted;
    }

    if (accessStore) {
      accessStore.recordPrintLog(job).catch(() => {});
    }

    const serialized = serializeJob(job);
    broadcast('job_updated', serialized);
    return serialized;
  }

  // Static assets for desktop UI, offline PDF-lib & PDF.js, and mobile upload portal
  app.get('/favicon.ico', (_req, res) => {
    const icoPath = path.join(__dirname, 'build', 'icon.ico');
    if (fs.existsSync(icoPath)) return res.sendFile(icoPath);
    return res.sendFile(path.join(__dirname, 'public', 'logo.png'));
  });
  app.use('/assets', express.static(path.join(__dirname, 'public')));
  app.get('/assets/pdf-lib.min.js', (_req, res) => {
    res.sendFile(path.join(__dirname, 'node_modules', 'pdf-lib', 'dist', 'pdf-lib.min.js'));
  });
  app.get('/assets/pdfjs/pdf.min.mjs', (_req, res) => {
    res.type('application/javascript');
    res.sendFile(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build', 'pdf.min.mjs'));
  });
  app.get('/assets/pdfjs/pdf.worker.min.mjs', (_req, res) => {
    res.type('application/javascript');
    res.sendFile(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs'));
  });

  function serveDesktopShell(_req, res) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }

  app.get('/', serveDesktopShell);
  app.get('/profile', serveDesktopShell);
  app.get('/support', serveDesktopShell);
  app.get('/admin/users/:id', serveDesktopShell);
  app.get('/admin/dashboard', serveDesktopShell);
  app.get('/admin/broadcast', serveDesktopShell);
  app.get('/admin/support', serveDesktopShell);
  app.get('/admin/support/:id', serveDesktopShell);

  // Resolves either the ephemeral fallback token OR an account's permanent fixed shop_qr_token
  function resolveQrToken(token) {
    if (!token) return { valid: false, reason: 'Invalid QR Code.' };
    if (accessStore) {
      const acc = accessStore.getAccountByQrToken(token);
      if (acc) {
        if (acc.status !== 'active') {
          return { valid: false, reason: `Shop QR Code disabled: account is ${acc.status}.` };
        }
        if (new Date(acc.validUntil).getTime() <= Date.now()) {
          return { valid: false, reason: 'Shop QR Code disabled: account validity expired.' };
        }
        return { valid: true, account: acc };
      }
    }
    if (token === sessionToken) {
      return { valid: true, account: null };
    }
    return { valid: false, reason: 'QR Code Expired or Reset. Please scan the latest QR code on the shop counter.' };
  }

  // Mobile customer upload route via QR
  app.get('/u/:token', (req, res) => {
    const resolved = resolveQrToken(req.params.token);
    if (!resolved.valid) {
      return res.status(403).send(
        `<!DOCTYPE html><html><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${DEFAULT_BRAND_NAME} — QR Unavailable</title><link rel="icon" type="image/svg+xml" href="/assets/logo.svg" /></head>` +
          `<body style="font-family:Inter,sans-serif;text-align:center;padding:40px;background:#F8FAFC;color:#0F172A;">` +
          `<img src="/assets/logo.svg" alt="${DEFAULT_BRAND_NAME}" width="56" height="56" style="border-radius:14px;margin-bottom:12px;" />` +
          `<h2>QR Session Unavailable</h2><p>${sanitizeText(resolved.reason, 200)}</p>` +
          `<p style="font-size:12px;color:#64748b;margin-top:20px;">${DEFAULT_BRAND_NAME}</p>` +
          `</body></html>`
      );
    }
    res.sendFile(path.join(__dirname, 'public', 'upload.html'));
  });

  // Server-Sent Events for real-time queue & customer status updates
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    let portalAccountId = null;
    if (req.query.portalToken && accessStore) {
      const resolved = resolveQrToken(String(req.query.portalToken));
      if (resolved.valid && resolved.account?.id) {
        portalAccountId = resolved.account.id;
      }
    }
    const sseAccountId = req.authAccount?.id || (!req.authDeleted ? req.authTokenSub : null) || null;
    sseClients.set(res, {
      accountId: sseAccountId,
      role: req.authAccount?.role || null,
      suspended: Boolean(req.authBlockedError),
      portalAccountId,
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    req.on('close', () => sseClients.delete(res));
  });

  let actualPort = port;

  function buildShopUploadUrl(req, activeToken) {
    const lanIp = getLocalLanIp();
    const forwardedHost = String(req.get('x-forwarded-host') || req.get('host') || '')
      .split(',')[0]
      .trim();
    const forwardedProto = String(req.get('x-forwarded-proto') || req.protocol || 'http')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const proto = forwardedProto === 'https' ? 'https' : 'http';
    const isLocalOrLoopbackHost =
      !forwardedHost || /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1)(:\d+)?$/i.test(forwardedHost);
    return !isLocalOrLoopbackHost
      ? `${proto}://${forwardedHost}/u/${activeToken}`
      : `http://${lanIp}:${actualPort}/u/${activeToken}`;
  }

  app.get('/api/session', async (req, res) => {
    if (accessStore?.pullAccountsFromSupabase) {
      const existing = !req.query.token && req.authTokenSub ? accessStore.getAccountById(req.authTokenSub) : null;
      await syncAccountsAndBroadcast({
        username: req.query.token ? null : existing?.username || null,
        ttlMs: 0,
      }).catch(() => {});
      if (!req.query.token && req.authTokenSub) {
        resolveAuthForReq(req);
      }
    }
    if (!req.query.token && req.authBlockedError) {
      return res.status(403).json({
        error: req.authBlockedError,
        expired: Boolean(req.authExpired),
        blocked: !req.authExpired,
      });
    }
    if (!req.query.token && req.authDeleted) {
      return res.status(401).json({
        error: 'Account was deleted or no longer exists. Contact Head Admin.',
        deleted: true,
      });
    }
    const lanIp = getLocalLanIp();
    const rawCfg = getAppConfig ? getAppConfig() : { autoDelete };

    let targetAcc = null;
    if (req.query.token && accessStore) {
      const resolved = resolveQrToken(String(req.query.token));
      if (!resolved.valid) {
        return res.status(403).json({ error: resolved.reason });
      }
      targetAcc = resolved.account;
    } else if (req.authAccount) {
      targetAcc = req.authAccount;
    }

    const effectiveCfg = resolveEffectiveConfig(rawCfg, targetAcc);
    const publicCfg = sanitizePublicConfig(effectiveCfg);

    const activeToken = targetAcc?.shopQrToken || sessionToken;
    const uploadUrl = buildShopUploadUrl(req, activeToken);
    const qrDataUrl = await QRCode.toDataURL(uploadUrl, {
      width: 320,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });

    const defaultFeatures = accessStore?.DEFAULT_MOBILE_FEATURES || {
      id_card_a4: true,
      passport_photo: true,
      image_to_pdf: true,
      smart_doc_enhancer: true,
      multi_page_nup: true,
      custom_passport_count: false,
      invoice_download: true,
    };
    const activeFeatures = targetAcc?.mobileFeatures || defaultFeatures;

    const shopMeta = targetAcc
      ? {
          ...publicCfg,
          shopName: resolveBrandDisplayName(targetAcc.shopName || publicCfg.shopName),
          brandName: DEFAULT_BRAND_NAME,
          shopLogo: targetAcc.shopLogo || '',
          mobileFeatures: activeFeatures,
          rateBwPerPage: Number(targetAcc.rateBw ?? publicCfg.rateBwPerPage),
          rateColorPerPage: Number(targetAcc.rateColor ?? publicCfg.rateColorPerPage),
          rateDuplexPerPage: Number(targetAcc.rateDuplex ?? 1.5),
        }
      : { ...publicCfg, mobileFeatures: activeFeatures };

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      token: activeToken,
      permanent: Boolean(targetAcc?.shopQrToken),
      lanIp,
      port: actualPort,
      uploadUrl,
      qrDataUrl,
      autoDelete: shopMeta.autoDelete,
      mobileFeatures: activeFeatures,
      config: shopMeta,
      shop: {
        id: targetAcc?.id || null,
        shopName: shopMeta.shopName,
        brandName: DEFAULT_BRAND_NAME,
        shopLogo: shopMeta.shopLogo || '',
        mobileFeatures: activeFeatures,
      },
    });
  });

  async function handleRotateQr(req, res, requireAccount = false) {
    if (requireAccount && !req.authAccount) {
      return res.status(401).json({ error: 'Authentication required to reset Shop QR Code.' });
    }
    let newToken = sessionToken;
    let updatedAccount = null;
    const prevAcc = req.authAccount || null;

    if (req.authAccount && accessStore) {
      const rotated = await accessStore.rotateShopQrToken(req.authAccount.id);
      if (rotated.error) {
        return res.status(rotated.statusCode || 400).json({ error: rotated.error });
      }
      updatedAccount = rotated.account;
      newToken = updatedAccount.shopQrToken;
    } else {
      sessionToken = crypto.randomBytes(4).toString('hex');
      newToken = sessionToken;
    }

    const uploadUrl = buildShopUploadUrl(req, newToken);
    const qrDataUrl = await QRCode.toDataURL(uploadUrl, {
      width: 320,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    if (updatedAccount) {
      broadcastAccountChanges(updatedAccount, prevAcc, { qrRotated: true });
    } else {
      broadcast('session_rotated', { token: newToken, uploadUrl });
    }
    res.json({ token: newToken, uploadUrl, qrDataUrl, account: updatedAccount });
  }

  app.post('/api/session/rotate', (req, res) => handleRotateQr(req, res, false));
  app.post('/api/session/reset-qr', requireAuth(), (req, res) => handleRotateQr(req, res, true));

  app.get('/api/printers', async (_req, res) => {
    try {
      const list = getPrinters ? await Promise.resolve(getPrinters()) : [];
      res.json({ printers: Array.isArray(list) ? list : [], cloudMode: !getPrinters });
    } catch {
      res.json({ printers: [], cloudMode: !getPrinters });
    }
  });

  app.get('/api/config', (req, res) => {
    const rawCfg = getAppConfig ? getAppConfig() : { autoDelete };
    const effCfg = resolveEffectiveConfig(rawCfg, req.authAccount);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ config: sanitizePublicConfig(effCfg) });
  });

  function stripAdminOnlyConfigFields(body) {
    delete body.supabaseUrl;
    delete body.supabaseServiceKey;
    delete body.jwtSecret;
    delete body.requireAccountLogin;
    delete body.adminSupportPhone;
    delete body.adminSupportWhatsapp;
    delete body.adminSupportEmail;
    delete body.adminSupportUpi;
    delete body.adminRenewalNote;
    delete body.subscriptionMonthlyFeeInr;
    delete body.subscriptionRenewalDays;
    delete body.subscriptionRazorpayEnabled;
    delete body.subscriptionRazorpayKeyId;
    delete body.subscriptionRazorpayKeySecret;
    delete body.installedAppVersion;
    delete body.latestAppVersion;
    delete body.updateReleaseNotes;
    delete body.updateDownloadUrl;
    delete body.updateReleasedAt;
    delete body.versionHistory;
  }

  let lastPulledVersion = 0;
  let lastLocalConfigWriteAt = 0;

  function deepMergeThemeConfig(existingCfg, updates) {
    if (!updates?.theme || typeof updates.theme !== 'object') return updates;
    return {
      ...updates,
      theme: {
        ...(existingCfg?.theme || {}),
        ...updates.theme,
        showHeaderLogo: true,
        showHeaderSubtitle: true,
      },
    };
  }

  async function handleUpdateConfig(req, res, isSettingsEndpoint = false) {
    const rawCfg = getAppConfig ? getAppConfig() : {};
    const body = { ...(req.body || {}) };
    if (body.razorpayKeySecret !== undefined && !String(body.razorpayKeySecret).trim()) {
      delete body.razorpayKeySecret;
    }
    if (body.subscriptionRazorpayKeySecret !== undefined && !String(body.subscriptionRazorpayKeySecret).trim()) {
      delete body.subscriptionRazorpayKeySecret;
    }
    if (req.authAccount?.role !== 'head_admin') {
      stripAdminOnlyConfigFields(body);
    }
    if (typeof body.autoDelete === 'boolean' && !req.authAccount) {
      autoDelete = body.autoDelete;
    }

    if (req.authAccount && accessStore) {
      const accountPatch = {};
      const globalPatch = {};
      for (const [k, v] of Object.entries(body)) {
        if (ACCOUNT_SCOPED_CONFIG_KEYS.has(k)) {
          accountPatch[k] = v;
        } else {
          globalPatch[k] = v;
        }
      }
      let latestAcc = req.authAccount;
      if (Object.keys(accountPatch).length > 0) {
        if (accountPatch.theme && typeof accountPatch.theme === 'object') {
          accountPatch.theme = {
            ...accountPatch.theme,
            showHeaderLogo: true,
            showHeaderSubtitle: true,
          };
        }
        const updRes = await accessStore.updateAccount(req.authAccount.id, {
          settings: accountPatch,
          shopName: accountPatch.shopName !== undefined ? sanitizeText(accountPatch.shopName, 80) : undefined,
          rateBw: accountPatch.rateBwPerPage,
          rateColor: accountPatch.rateColorPerPage,
        });
        if (updRes?.error) {
          return res.status(updRes.statusCode || 400).json({ error: updRes.error });
        }
        latestAcc = updRes.account;
      }
      let latestBaseCfg = rawCfg;
      if (Object.keys(globalPatch).length > 0 && req.authAccount.role === 'head_admin' && updateAppConfig) {
        lastLocalConfigWriteAt = Date.now();
        latestBaseCfg = await updateAppConfig(globalPatch);
      }
      const effCfg = resolveEffectiveConfig(latestBaseCfg, latestAcc);
      const publicCfg = sanitizePublicConfig(effCfg);
      if (Object.keys(accountPatch).length > 0) {
        broadcastAccountChanges(latestAcc, req.authAccount, { settingsChanged: true });
      } else {
        broadcast('config_updated', { ...publicCfg, _targetAccountId: latestAcc.id });
      }
      if (isSettingsEndpoint) {
        return res.json({ autoDelete: publicCfg.autoDelete, config: publicCfg, account: latestAcc });
      }
      return res.json({ config: publicCfg, account: latestAcc });
    }

    const legacyBody = deepMergeThemeConfig(rawCfg, body);
    lastLocalConfigWriteAt = Date.now();
    const cfg = updateAppConfig ? await updateAppConfig(legacyBody) : { autoDelete };
    const publicCfg = sanitizePublicConfig(cfg);
    broadcast('config_updated', publicCfg);
    if (isSettingsEndpoint) {
      return res.json({ autoDelete: cfg.autoDelete, config: publicCfg });
    }
    return res.json({ config: publicCfg });
  }

  app.post('/api/config', requireAuth(), (req, res) => handleUpdateConfig(req, res, false));
  app.post('/api/settings', requireAuth(), (req, res) => handleUpdateConfig(req, res, true));

  function buildRenewalInfo(acc, cfg = {}) {
    const feeInr =
      Number(acc?.planFeeInr) > 0
        ? Number(acc.planFeeInr)
        : Number(cfg.subscriptionMonthlyFeeInr ?? 499);
    const renewalDays = Math.max(1, parseInt(cfg.subscriptionRenewalDays, 10) || 30);
    const rzpEnabled = Boolean(
      cfg.subscriptionRazorpayEnabled && cfg.subscriptionRazorpayKeyId && cfg.subscriptionRazorpayKeySecret
    );
    return {
      accountId: acc.id,
      username: acc.username,
      shopName: resolveBrandDisplayName(acc.shopName),
      validUntil: acc.validUntil,
      renewalDays,
      feeInr,
      razorpayEnabled: rzpEnabled,
      razorpayKeyId: rzpEnabled ? cfg.subscriptionRazorpayKeyId : '',
      adminContact: {
        phone: cfg.adminSupportPhone || '7835894055',
        whatsapp: cfg.adminSupportWhatsapp || '7835894055',
        email: cfg.adminSupportEmail || 'rajan88711@gmail.com',
        upi: cfg.adminSupportUpi || '',
        note:
          cfg.adminRenewalNote ||
          'Contact Head Admin or pay via UPI, then submit your confirmation so Head Admin can verify and extend your plan.',
      },
    };
  }

  async function enrichRenewalUpiQr(info) {
    const upi = info?.adminContact?.upi;
    if (!upi) return info;
    try {
      const pa = encodeURIComponent(upi);
      const pn = encodeURIComponent(`${DEFAULT_BRAND_NAME} Subscription`);
      const tn = encodeURIComponent(`Renew ${info.username}`);
      const upiUrl = `upi://pay?pa=${pa}&pn=${pn}&am=${Number(info.feeInr || 499).toFixed(2)}&cu=INR&tn=${tn}`;
      const upiQrDataUrl = await QRCode.toDataURL(upiUrl, { width: 200, margin: 1 });
      return { ...info, upiUrl, upiQrDataUrl };
    } catch {
      return info;
    }
  }

  function extractRenewalAccount(req) {
    if (!accessStore) return { error: 'Account store not initialized', status: 503 };
    const authHeader = String(req.headers.authorization || '');
    const rawToken =
      (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') ||
      String(req.body?.renewalToken || req.query?.renewalToken || '').trim();
    if (!rawToken) return { error: 'Renewal token required', status: 401 };
    const decoded = verifyJwt(rawToken, getJwtSecret());
    if (!decoded?.sub || decoded.purpose !== 'subscription_renewal') {
      return { error: 'Invalid or expired renewal session. Please sign in again.', status: 401 };
    }
    const acc = accessStore.getAccountById(decoded.sub);
    if (!acc) return { error: 'Account not found', status: 404 };
    if (acc.status !== 'active') return { error: 'Your account has been suspended. Please contact admin.', status: 403 };
    return { account: acc };
  }

  // Closed-Access Auth & Head Admin RBAC Endpoints (Public signup disabled: enable_signup = false)
  app.post('/api/auth/register', (_req, res) => {
    res.status(403).json({ error: 'Public self-registration is disabled. Contact Head Admin.' });
  });

  app.post('/api/auth/login', async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    const ip = req.ip || req.socket?.remoteAddress || 'local';
    const rate = checkLoginRate(ip);
    if (!rate.allowed) {
      return res.status(429).json({
        error: `Too many failed login attempts. Try again in ${rate.retrySec}s.`,
      });
    }
    const result = accessStore.authenticateAsync
      ? await accessStore.authenticateAsync(req.body?.username, req.body?.password)
      : accessStore.authenticate(req.body?.username, req.body?.password);
    if (!result.ok && result.expired && result.account) {
      clearLoginFail(ip);
      const cfg = getAppConfig ? getAppConfig() : {};
      const renewalToken = createJwt(
        {
          sub: result.account.id,
          username: result.account.username,
          role: result.account.role,
          purpose: 'subscription_renewal',
        },
        getJwtSecret(),
        3600
      );
      const renewalInfo = await enrichRenewalUpiQr(buildRenewalInfo(result.account, cfg));
      return res.status(402).json({
        expired: true,
        error: result.error,
        renewalToken,
        renewalInfo,
      });
    }
    if (!result.ok) {
      if (result.blocked) {
        return res.status(403).json({
          error: result.error,
          blocked: true,
          status: result.status || 'suspended',
        });
      }
      noteLoginFail(ip);
      return res.status(403).json({ error: result.error });
    }
    clearLoginFail(ip);
    if (result.account?.role === 'head_admin' && accessStore.pushAllAccountsToSupabase) {
      accessStore.pushAllAccountsToSupabase().catch(() => {});
    }
    const jwt = createJwt(
      { sub: result.account.id, username: result.account.username, role: result.account.role },
      getJwtSecret()
    );
    res.setHeader(
      'Set-Cookie',
      `sk_token=${encodeURIComponent(jwt)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PERSISTENT_SESSION_MAX_AGE}`
    );
    res.json({ token: jwt, account: result.account });
  });

  app.post('/api/subscription/status', (req, res) => {
    const resolved = extractRenewalAccount(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const acc = resolved.account;
    const cfg = getAppConfig ? getAppConfig() : {};
    const isNowActive = acc.status === 'active' && new Date(acc.validUntil).getTime() > Date.now();
    if (!isNowActive) {
      return res.json({ active: false, renewalInfo: buildRenewalInfo(acc, cfg) });
    }
    const jwt = createJwt({ sub: acc.id, username: acc.username, role: acc.role }, getJwtSecret());
    res.setHeader(
      'Set-Cookie',
      `sk_token=${encodeURIComponent(jwt)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PERSISTENT_SESSION_MAX_AGE}`
    );
    res.json({ active: true, token: jwt, account: acc });
  });

  const subOrders = new Map();
  app.post('/api/subscription/razorpay-order', async (req, res) => {
    const resolved = extractRenewalAccount(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const acc = resolved.account;
    const cfg = getAppConfig ? getAppConfig() : {};
    if (!cfg.subscriptionRazorpayEnabled || !cfg.subscriptionRazorpayKeyId || !cfg.subscriptionRazorpayKeySecret) {
      return res.status(400).json({ error: 'Razorpay auto-renewal is not configured. Please contact Head Admin.' });
    }
    const info = buildRenewalInfo(acc, cfg);
    const amountPaise = Math.max(100, Math.round(info.feeInr * 100));
    const auth = Buffer.from(`${cfg.subscriptionRazorpayKeyId}:${cfg.subscriptionRazorpayKeySecret}`).toString('base64');
    try {
      const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: amountPaise,
          currency: 'INR',
          receipt: `sub_${acc.id.slice(0, 10)}_${Date.now()}`,
          notes: { accountId: acc.id, username: acc.username, renewalDays: String(info.renewalDays) },
        }),
      });
      const orderData = await rzpRes.json();
      if (!rzpRes.ok) {
        return res.status(400).json({ error: formatRazorpayOrderError(rzpRes.status, orderData) });
      }
      subOrders.set(orderData.id, { accountId: acc.id, feeInr: info.feeInr, renewalDays: info.renewalDays });
      res.json({
        orderId: orderData.id,
        amountPaise: orderData.amount,
        currency: orderData.currency || 'INR',
        keyId: cfg.subscriptionRazorpayKeyId,
        feeInr: info.feeInr,
        renewalDays: info.renewalDays,
        shopName: resolveBrandDisplayName(acc.shopName),
      });
    } catch (err) {
      res.status(502).json({ error: err?.message || 'Unable to reach Razorpay API' });
    }
  });

  app.post('/api/subscription/razorpay-verify', async (req, res) => {
    const resolved = extractRenewalAccount(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    const acc = resolved.account;
    const cfg = getAppConfig ? getAppConfig() : {};
    if (!cfg.subscriptionRazorpayKeySecret) {
      return res.status(400).json({ error: 'Subscription Razorpay secret is not configured.' });
    }
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    const valid = verifyRazorpaySignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      cfg.subscriptionRazorpayKeySecret
    );
    if (!valid) {
      return res.status(400).json({ error: 'Subscription payment signature verification failed.' });
    }
    const orderMeta = subOrders.get(razorpay_order_id) || buildRenewalInfo(acc, cfg);
    subOrders.delete(razorpay_order_id);
    const extended = await accessStore.extendAccountValidity(
      acc.id,
      orderMeta.renewalDays || 30,
      orderMeta.feeInr || 499
    );
    if (!extended.ok) {
      return res.status(extended.statusCode || 400).json({ error: extended.error });
    }
    const jwt = createJwt(
      { sub: extended.account.id, username: extended.account.username, role: extended.account.role },
      getJwtSecret()
    );
    res.setHeader(
      'Set-Cookie',
      `sk_token=${encodeURIComponent(jwt)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PERSISTENT_SESSION_MAX_AGE}`
    );
    res.json({ verified: true, token: jwt, account: extended.account, addedDays: extended.addedDays });
  });

  app.post('/api/subscription/manual-confirm', async (req, res) => {
    const resolved = extractRenewalAccount(req);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    if (!accessStore?.submitRenewalRequest) {
      return res.status(503).json({ error: 'Renewal request store unavailable' });
    }
    const acc = resolved.account;
    const cfg = getAppConfig ? getAppConfig() : {};
    const info = buildRenewalInfo(acc, cfg);
    const out = await accessStore.submitRenewalRequest({
      accountId: acc.id,
      amountInr: req.body?.amountInr !== undefined ? Number(req.body.amountInr) : info.feeInr,
      renewalDays: info.renewalDays,
      paymentMethod: cfg.adminSupportUpi ? 'manual_upi' : 'manual_contact',
      utrRef: sanitizeText(req.body?.utrRef || req.body?.transactionId || '', 80),
      note: sanitizeText(req.body?.note || '', 300),
    });
    if (!out.ok) return res.status(out.statusCode || 400).json({ error: out.error });
    broadcast('renewal_request_updated', { type: 'created', request: out.request });
    res.json({ ok: true, request: out.request });
  });

  app.get('/api/admin/renewal-requests', requireAuth('head_admin'), (req, res) => {
    if (!accessStore?.listRenewalRequests) return res.json({ requests: [] });
    const status = String(req.query?.status || '');
    res.json({ requests: accessStore.listRenewalRequests(status) });
  });

  app.post('/api/admin/renewal-requests/:id/review', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore?.reviewRenewalRequest) {
      return res.status(503).json({ error: 'Renewal review store unavailable' });
    }
    const out = await accessStore.reviewRenewalRequest({
      requestId: req.params.id,
      action: req.body?.action,
      extendDays: req.body?.extendDays,
      reviewerUsername: req.authAccount.username,
    });
    if (!out.ok) return res.status(out.statusCode || 400).json({ error: out.error });
    broadcast('renewal_request_updated', { type: 'reviewed', request: out.request, account: out.account || null });
    if (out.account) {
      broadcastAccountChanges(out.account, null);
    }
    res.json(out);
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', 'sk_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    res.json({ ok: true });
  });

  const forceProfileRefresh = (req, _res, next) => {
    req._forceAccountSync = true;
    next();
  };

  app.get('/api/profile', forceProfileRefresh, requireAuth(), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: req.authAccount });
  });

  app.get('/api/auth/me', forceProfileRefresh, requireAuth(), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: req.authAccount });
  });

  app.patch('/api/profile', requireAuth(), async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    const prevAcc = req.authAccount;
    const { shopName, shopLogo, password, rateBw, rateColor, rateDuplex, mobileFeatures } = req.body || {};
    const result = await accessStore.updateAccount(req.authAccount.id, {
      shopName: shopName !== undefined ? sanitizeText(shopName, 80) : undefined,
      shopLogo,
      password,
      rateBw,
      rateColor,
      rateDuplex,
      mobileFeatures,
    });
    if (result?.error) return res.status(result.statusCode || 400).json({ error: result.error });
    broadcastAccountChanges(result.account, prevAcc, {
      mobileFeatures: Boolean(mobileFeatures && typeof mobileFeatures === 'object'),
      settingsChanged: Boolean(
        shopName !== undefined || rateBw !== undefined || rateColor !== undefined || rateDuplex !== undefined
      ),
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: result.account });
  });

  app.get('/api/admin/supabase-status', requireAuth('head_admin'), (_req, res) => {
    const cfg = getAppConfig ? getAppConfig() : {};
    const fromEnv = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
    const configured = Boolean((process.env.SUPABASE_URL || cfg.supabaseUrl) && (process.env.SUPABASE_SERVICE_ROLE_KEY || cfg.supabaseServiceKey));
    res.json({
      configured,
      fromEnv,
      hasUrl: Boolean(process.env.SUPABASE_URL || cfg.supabaseUrl),
      hasKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY || cfg.supabaseServiceKey),
      label: fromEnv
        ? 'Supabase: Auto-Configured (Local Env)'
        : configured
        ? 'Supabase: Configured (Local Config)'
        : 'Supabase: Not Configured',
    });
  });

  app.get('/api/admin/accounts', requireAuth('head_admin'), async (_req, res) => {
    if (!accessStore) return res.json({ accounts: [] });
    if (accessStore.pullAccountsFromSupabase) {
      await accessStore.pullAccountsFromSupabase().catch(() => {});
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ accounts: accessStore.listAccounts() });
  });

  app.get('/api/admin/dashboard', requireAuth('head_admin'), (_req, res) => {
    if (!accessStore?.getAdminDashboardStats) {
      return res.json({ totalCustomers: 0, totalPaymentReceivedInr: 0, totalUpcomingBalanceInr: 0, customers: [] });
    }
    res.json(accessStore.getAdminDashboardStats());
  });

  app.get('/api/admin/accounts/:id', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    const acc = accessStore.getAccountById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Account not found' });
    const lanIp = getLocalLanIp();
    const uploadUrl = acc.shopQrToken ? `http://${lanIp}:${actualPort}/u/${acc.shopQrToken}` : '';
    const qrDataUrl = uploadUrl
      ? await QRCode.toDataURL(uploadUrl, { width: 260, margin: 2, color: { dark: '#0f172a', light: '#ffffff' } })
      : '';
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: acc, uploadUrl, qrDataUrl });
  });

  app.post('/api/admin/accounts', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    try {
      const body = req.body || {};
      const account = await accessStore.createAccount({
        ...body,
        username: sanitizeText(body.username, 100),
        shopName: sanitizeText(body.shopName, 80),
        brandName: sanitizeText(body.brandName || DEFAULT_BRAND_NAME, 80),
      });
      res.status(201).json({ account });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.patch('/api/admin/accounts/:id', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    const prevAcc = accessStore.getAccountById(req.params.id);
    const body = req.body || {};
    const settingsPatch =
      body.settings && typeof body.settings === 'object' ? { ...body.settings } : {};
    let hasTopScopedSetting = false;
    for (const k of ACCOUNT_SCOPED_CONFIG_KEYS) {
      if (body[k] !== undefined && k !== 'shopName' && k !== 'rateBwPerPage' && k !== 'rateColorPerPage') {
        settingsPatch[k] = body[k];
        hasTopScopedSetting = true;
      }
    }
    if (body.shopName !== undefined) {
      settingsPatch.shopName = sanitizeText(body.shopName, 80);
    }
    if (body.rateBw !== undefined) settingsPatch.rateBwPerPage = Number(body.rateBw);
    if (body.rateColor !== undefined) settingsPatch.rateColorPerPage = Number(body.rateColor);
    const result = await accessStore.updateAccount(req.params.id, {
      ...body,
      username: body.username !== undefined ? sanitizeText(body.username, 100) : undefined,
      shopName: body.shopName !== undefined ? sanitizeText(body.shopName, 80) : undefined,
      brandName: body.brandName !== undefined ? sanitizeText(body.brandName, 80) : undefined,
      ...(Object.keys(settingsPatch).length > 0 ? { settings: settingsPatch } : {}),
    });
    if (result?.error) return res.status(result.statusCode || 400).json({ error: result.error });
    const updatedAcc = result.account || result;
    broadcastAccountChanges(updatedAcc, prevAcc, {
      mobileFeatures: Boolean(body.mobileFeatures && typeof body.mobileFeatures === 'object'),
      qrRotated: body.resetQrToken === true,
      settingsChanged: Boolean(
        hasTopScopedSetting ||
          body.settings ||
          body.shopName !== undefined ||
          body.rateBw !== undefined ||
          body.rateColor !== undefined ||
          body.rateDuplex !== undefined
      ),
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: updatedAcc });
  });

  app.patch('/api/admin/accounts/:id/status', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    const prevAcc = accessStore.getAccountById(req.params.id);
    const body = req.body || {};
    const result = await accessStore.updateAccount(req.params.id, {
      status: body.status,
      addDays: body.addDays,
      validUntil: body.validUntil,
    });
    if (result?.error) return res.status(result.statusCode || 400).json({ error: result.error });
    const updatedAcc = result.account || result;
    broadcastAccountChanges(updatedAcc, prevAcc);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: updatedAcc });
  });

  app.post('/api/admin/accounts/:id/rotate-qr', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    const prevAcc = accessStore.getAccountById(req.params.id);
    const rotated = await accessStore.rotateShopQrToken(req.params.id);
    if (rotated?.error) return res.status(rotated.statusCode || 400).json({ error: rotated.error });
    const updatedAcc = rotated.account || rotated;
    const uploadUrl = buildShopUploadUrl(req, updatedAcc.shopQrToken);
    const qrDataUrl = await QRCode.toDataURL(uploadUrl, {
      width: 320,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    broadcastAccountChanges(updatedAcc, prevAcc, { qrRotated: true });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ account: updatedAcc, token: updatedAcc.shopQrToken, uploadUrl, qrDataUrl });
  });

  app.delete('/api/admin/accounts/:id', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });
    const result = await accessStore.deleteAccount(req.params.id);
    if (result?.error) return res.status(result.statusCode || 400).json({ error: result.error });
    if (result.account) {
      broadcastAccountDeleted(result.account);
    }
    res.json({ deleted: true, account: result.account || null });
  });

  app.get('/api/app/version', (_req, res) => {
    const cfg = getAppConfig ? getAppConfig() : {};
    res.json(getAppVersionInfo(cfg));
  });

  app.post('/api/app/apply-update', requireAuth(), async (_req, res) => {
    let cfg = getAppConfig ? getAppConfig() : {};
    if (accessStore?.pullGlobalConfig) {
      try {
        const remote = await accessStore.pullGlobalConfig();
        if (remote?.payload) {
          const remoteCopy = { ...remote.payload };
          delete remoteCopy.installedAppVersion;
          delete remoteCopy.appVersion;
          const merged = deepMergeThemeConfig(cfg, remoteCopy);
          cfg = updateAppConfig ? await updateAppConfig(merged) : { ...cfg, ...merged };
          if (remote.version) lastPulledVersion = Math.max(lastPulledVersion, Number(remote.version));
        }
      } catch {}
    }
    const verInfo = getAppVersionInfo(cfg);
    const targetVersion = verInfo.latestVersion || verInfo.currentVersion;
    lastLocalConfigWriteAt = Date.now();
    const updatedCfg = updateAppConfig
      ? await updateAppConfig({ installedAppVersion: targetVersion })
      : { ...cfg, installedAppVersion: targetVersion };
    const publicCfg = sanitizePublicConfig(updatedCfg);
    broadcast('app_updated', publicCfg.appVersion);
    broadcast('config_updated', publicCfg);
    res.json({
      ok: true,
      appliedVersion: targetVersion,
      appVersion: publicCfg.appVersion,
      config: publicCfg,
    });
  });

  app.post('/api/admin/push-update', requireAuth('head_admin'), async (req, res) => {
    const currentCfg = getAppConfig ? getAppConfig() : {};
    const curVerInfo = getAppVersionInfo(currentCfg);
    const body = deepMergeThemeConfig(currentCfg, { ...(req.body || {}) });
    if (body.latestAppVersion || body.bumpVersion !== false) {
      const targetLatest = body.latestAppVersion
        ? String(body.latestAppVersion).replace(/^v/i, '').trim()
        : bumpPatchVersion(curVerInfo.latestVersion);
      body.latestAppVersion = targetLatest;
      body.updateReleasedAt = new Date().toISOString();
      const prevHist = Array.isArray(currentCfg.versionHistory) ? currentCfg.versionHistory : [];
      const newEntry = {
        version: targetLatest,
        releaseNotes: sanitizeText(body.updateReleaseNotes || `Release v${targetLatest}`, 400),
        releasedAt: body.updateReleasedAt,
        pushedBy: req.authAccount?.username || 'head_admin',
      };
      body.versionHistory = [newEntry, ...prevHist.filter((h) => h.version !== targetLatest)].slice(0, 25);
    }
    if (body.updateReleaseNotes !== undefined) {
      body.updateReleaseNotes = sanitizeText(body.updateReleaseNotes, 400);
    }
    if (body.updateDownloadUrl !== undefined) {
      const cleanUrl = String(body.updateDownloadUrl || '').trim();
      body.updateDownloadUrl = /^https:\/\//i.test(cleanUrl) ? cleanUrl : '';
    }
    delete body.bumpVersion;
    delete body.installedAppVersion;

    lastLocalConfigWriteAt = Date.now();
    const cfg = updateAppConfig ? await updateAppConfig(body) : currentCfg;
    const publicCfg = sanitizePublicConfig(cfg);
    if (publicCfg.appVersion?.updateAvailable) {
      broadcast('app_update_available', publicCfg.appVersion);
    }
    let syncRes = { pushed: false, skipped: true };
    if (accessStore?.pushGlobalConfig) {
      const remotePayload = { ...publicCfg };
      delete remotePayload.installedAppVersion;
      syncRes = await accessStore.pushGlobalConfig(remotePayload, req.authAccount?.username || 'head_admin');
      if (syncRes?.version) lastPulledVersion = Math.max(lastPulledVersion, Number(syncRes.version));
    }
    res.json({ ok: true, config: publicCfg, appVersion: publicCfg.appVersion, sync: syncRes });
  });

  app.post('/api/admin/pull-update', async (req, res) => {
    if (!accessStore?.pullGlobalConfig) return res.json({ updated: false });
    const remote = await accessStore.pullGlobalConfig();
    if (!remote?.payload) return res.json({ updated: false });
    const remoteVer = Number(remote.version || 0);
    // Prevent 30s background polling from reverting newer local theme/config edits or re-broadcasting identical state
    if (remoteVer <= lastPulledVersion || remoteVer * 1000 < lastLocalConfigWriteAt - 2000) {
      return res.json({ updated: false, version: remoteVer });
    }
    lastPulledVersion = remoteVer;
    const remoteCopy = { ...remote.payload };
    delete remoteCopy.installedAppVersion;
    delete remoteCopy.appVersion;
    for (const k of ACCOUNT_SCOPED_CONFIG_KEYS) {
      delete remoteCopy[k];
    }
    const cfg = updateAppConfig ? await updateAppConfig(remoteCopy) : getAppConfig ? getAppConfig() : {};
    const publicCfg = sanitizePublicConfig(resolveEffectiveConfig(cfg, req.authAccount));
    if (publicCfg.appVersion?.updateAvailable) {
      broadcast('app_update_available', publicCfg.appVersion);
    }
    res.json({ updated: true, version: remote.version, config: publicCfg, appVersion: publicCfg.appVersion });
  });

  app.post('/api/admin/test-supabase', requireAuth('head_admin'), async (_req, res) => {
    if (!accessStore?.testSupabaseConnection) {
      return res.status(503).json({ ok: false, error: 'Store not initialized' });
    }
    const result = await accessStore.testSupabaseConnection();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/admin/logs', requireAuth('head_admin'), (_req, res) => {
    if (!accessStore) return res.json({ logs: [] });
    res.json({ logs: accessStore.listLogs() });
  });

  // --- Terminal Heartbeat & Global Broadcast Endpoints ---
  app.post('/api/terminal/heartbeat', requireAuth(), async (req, res) => {
    if (!accessStore?.recordTerminalHeartbeat) {
      return res.status(503).json({ error: 'Heartbeat store not initialized' });
    }
    const activeQueueCount = Array.from(jobs.values()).filter((j) =>
      ['pending', 'printing', 'awaiting_payment'].includes(j.status)
    ).length;
    try {
      const hb = await accessStore.recordTerminalHeartbeat({
        terminalId: req.body?.terminalId || `term_${req.authAccount.id.slice(0, 8)}`,
        shopUserId: req.authAccount.id,
        shopName: resolveBrandDisplayName(req.authAccount.shopName),
        localIp: getLocalLanIp(),
        appVersion: sanitizeText(req.body?.appVersion || '1.0.0', 24) || '1.0.0',
        activeQueueCount: req.body?.activeQueueCount ?? activeQueueCount,
      });
      broadcast('heartbeat_updated', hb);
      res.json({ heartbeat: hb });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/broadcasts/active', requireAuth(), async (req, res) => {
    if (!accessStore?.listBroadcasts) return res.json({ broadcasts: [] });
    const list = await accessStore.listBroadcasts(req.authAccount.id);
    res.json({ broadcasts: list });
  });

  app.get('/api/admin/heartbeats', requireAuth('head_admin'), async (_req, res) => {
    if (!accessStore?.listTerminalHeartbeats) return res.json({ heartbeats: [] });
    const list = await accessStore.listTerminalHeartbeats();
    res.json({ heartbeats: list });
  });

  app.get('/api/admin/broadcasts', requireAuth('head_admin'), async (_req, res) => {
    if (!accessStore?.listBroadcasts) return res.json({ broadcasts: [] });
    const list = await accessStore.listBroadcasts();
    res.json({ broadcasts: list });
  });

  app.post('/api/admin/broadcast', requireAuth('head_admin'), async (req, res) => {
    if (!accessStore?.createBroadcast) {
      return res.status(503).json({ error: 'Broadcast store not initialized' });
    }
    try {
      const item = await accessStore.createBroadcast({
        title: sanitizeText(req.body?.title, 120),
        message: sanitizeText(req.body?.message, 1000),
        targetScope: sanitizeText(req.body?.targetScope || 'all', 32) || 'all',
        createdBy: req.authAccount.id,
      });
      broadcast('global_broadcast', item);
      res.status(201).json({ broadcast: item });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Support Chat & Unique Conversation ID Tracking Endpoints ---
  app.get('/api/support/tickets', requireAuth(), async (req, res) => {
    if (!accessStore?.listSupportTickets) return res.json({ tickets: [] });
    if (accessStore?.pullSupportTicketsFromSupabase) {
      await Promise.race([
        accessStore.pullSupportTicketsFromSupabase().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    }
    const tickets = accessStore.listSupportTickets({
      userId: req.authAccount.id,
      role: req.authAccount.role,
      status: req.query.status || 'all',
      search: req.query.search || '',
    });
    res.json({ tickets });
  });

  app.post('/api/support/tickets', requireAuth(), async (req, res) => {
    if (!accessStore?.createSupportTicket) {
      return res.status(503).json({ error: 'Support store not initialized' });
    }
    try {
      const created = await accessStore.createSupportTicket({
        userId: req.authAccount.id,
        shopName: resolveBrandDisplayName(req.authAccount.shopName),
        username: req.authAccount.username,
        subject: sanitizeText(req.body?.subject, 160),
        message: sanitizeText(req.body?.message, 2000),
        attachmentData: req.body?.attachmentData || '',
      });
      broadcast('support_updated', { ticketId: created.ticket.id, ticket: created.ticket });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/support/tickets/:id', requireAuth(), async (req, res) => {
    if (!accessStore?.getSupportTicketDetail) {
      return res.status(503).json({ error: 'Support store not initialized' });
    }
    if (accessStore?.pullSupportTicketsFromSupabase) {
      await Promise.race([
        accessStore.pullSupportTicketsFromSupabase().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    }
    const detail = accessStore.getSupportTicketDetail(req.params.id, {
      userId: req.authAccount.id,
      role: req.authAccount.role,
    });
    if (detail.error) return res.status(detail.statusCode || 400).json({ error: detail.error });
    res.json(detail);
  });

  app.post('/api/support/tickets/:id/messages', requireAuth(), async (req, res) => {
    if (!accessStore?.addSupportMessage) {
      return res.status(503).json({ error: 'Support store not initialized' });
    }
    const result = await accessStore.addSupportMessage({
      ticketId: req.params.id,
      senderId: req.authAccount.id,
      senderRole: req.authAccount.role === 'head_admin' ? 'head_admin' : 'shop_user',
      message: sanitizeText(req.body?.message, 2000),
      attachmentData: req.body?.attachmentData || '',
    });
    if (result.error) return res.status(result.statusCode || 400).json({ error: result.error });
    broadcast('support_updated', {
      ticketId: result.ticket.id,
      ticket: result.ticket,
      message: result.message,
    });
    res.status(201).json(result);
  });

  app.patch('/api/support/tickets/:id/status', requireAuth(), async (req, res) => {
    if (!accessStore?.updateSupportTicketStatus) {
      return res.status(503).json({ error: 'Support store not initialized' });
    }
    const result = await accessStore.updateSupportTicketStatus({
      ticketId: req.params.id,
      nextStatus: req.body?.status,
      actorId: req.authAccount.id,
      actorRole: req.authAccount.role,
    });
    if (result.error) return res.status(result.statusCode || 400).json({ error: result.error });
    broadcast('support_updated', {
      ticketId: result.ticket.id,
      ticket: result.ticket,
      message: result.systemMessage || null,
    });
    res.json(result);
  });

  function canAccessJob(req, job) {
    if (!job.ownerAccountId) return true;
    const reqKey = String(req.query?.internalKey || req.headers['x-internal-print-key'] || '');
    if (reqKey && reqKey === internalPrintKey) return true;
    if (req.authAccount?.id === job.ownerAccountId) return true;
    const qToken = String(req.query?.token || req.headers['x-portal-token'] || '');
    if (qToken) {
      const resolved = resolveQrToken(qToken);
      if (resolved.valid && resolved.account?.id === job.ownerAccountId) return true;
    }
    return false;
  }

  app.get('/api/jobs', (req, res) => {
    if (req.authBlockedError) {
      return res.status(403).json({ error: req.authBlockedError, expired: Boolean(req.authExpired) });
    }
    const authId = req.authAccount?.id || null;
    const list = Array.from(jobs.values())
      .filter((j) => (authId ? j.ownerAccountId === authId : !j.ownerAccountId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(serializeJob);
    res.json({ jobs: list });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json({ job: serializeJob(job) });
  });

  app.get('/api/jobs/:id/file', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.fileDeleted || !fs.existsSync(job.filePath)) {
      return res.status(404).json({ error: 'File no longer available' });
    }
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Access denied: job belongs to another account.' });
    }
    res.setHeader('Content-Type', job.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(job.originalName)}"`);
    res.sendFile(job.filePath);
  });

  // Same-origin print view for reliable Electron silent/dialog printing (Images + PDFs via PDF.js)
  app.get('/api/jobs/:id/print-view', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.fileDeleted || !fs.existsSync(job.filePath)) {
      return res.status(404).send('File not available');
    }
    if (!canAccessJob(req, job)) {
      return res.status(403).send('Access denied: job belongs to another account.');
    }

    const colorFilter = job.colorMode === 'bw' ? 'filter: grayscale(100%);' : '';
    const isPdf = job.mimeType === 'application/pdf';
    const isLandscape = job.orientation === 'landscape';
    const pageCssSize = job.paperSize === '4x6' ? '4in 6in' : job.paperSize || 'A4';
    const sheetAspect =
      job.paperSize === '4x6'
        ? isLandscape
          ? '6 / 4'
          : '4 / 6'
        : isLandscape
        ? '297 / 210'
        : '210 / 297';

    if (!isPdf) {
      const marginMm = Math.max(0, Math.min(20, Number(job.pageMarginMm ?? 0)));
      const keyQ = req.query.internalKey ? `?internalKey=${encodeURIComponent(String(req.query.internalKey))}` : '';
      return res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    @page { size: ${pageCssSize} ${isLandscape ? 'landscape' : 'portrait'}; margin: ${marginMm}mm; }
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #fff; display: flex; align-items: center; justify-content: center; box-sizing: border-box; }
    .orient-pill { display: none; }
    .sheet-frame { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }
    @media screen {
      html, body { height: auto; min-height: 100%; background: #e2e8f0; flex-direction: column; padding: 12px 0; }
      .orient-pill { display: inline-block; font: 700 11px/1.2 Inter, sans-serif; color: #0369a1; background: #e0f2fe; border: 1px solid #bae6fd; border-radius: 999px; padding: 4px 10px; margin-bottom: 10px; }
      .sheet-frame { width: min(92vw, ${isLandscape ? '760px' : '500px'}); aspect-ratio: ${sheetAspect}; background: ${marginMm > 0 ? '#fffbeb' : '#fff'}; padding: ${marginMm}mm; box-sizing: border-box; border-radius: 4px; box-shadow: 0 6px 20px rgba(15, 23, 42, 0.14); border: 1px solid #cbd5e1; }
      img { outline: ${marginMm > 0 ? '1px dashed #0284c7' : 'none'}; background: #fff; }
    }
    img { width: 100%; height: 100%; max-width: 100%; max-height: 100%; object-fit: contain; ${colorFilter} }
  </style>
</head>
<body>
  <div class="orient-pill">${isLandscape ? 'Landscape' : 'Portrait'} &bull; ${job.paperSize || 'A4'} &bull; ${marginMm <= 0 ? 'No Margin (Nano)' : marginMm + 'mm Margin'}</div>
  <div class="sheet-frame"><img id="docImg" src="/api/jobs/${job.id}/file${keyQ}" /></div>
  <script>
    window.__PRINT_READY__ = false;
    const img = document.getElementById('docImg');
    img.decode().catch(() => {}).finally(() => { window.__PRINT_READY__ = true; });
  </script>
</body>
</html>`);
    }

    const pdfMarginMm = Math.max(0, Math.min(20, Number(job.pageMarginMm ?? 0)));
    const isSpool = req.query.spool === '1';
    const keyQ = req.query.internalKey ? `?internalKey=${encodeURIComponent(String(req.query.internalKey))}` : '';
    return res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    @page { size: ${pageCssSize} ${isLandscape ? 'landscape' : 'portrait'}; margin: ${pdfMarginMm}mm; }
    html, body { margin: 0; padding: 0; background: #fff; }
    .orient-pill { display: none; }
    #pages { margin: 0; padding: 0; }
    @media screen {
      body { background: #e2e8f0; text-align: center; padding: 12px 0; }
      .orient-pill { display: inline-block; font: 700 11px/1.2 Inter, sans-serif; color: #0369a1; background: #e0f2fe; border: 1px solid #bae6fd; border-radius: 999px; padding: 4px 10px; margin-bottom: 10px; }
      .pdf-sheet { width: min(92vw, ${isLandscape ? '760px' : '520px'}); aspect-ratio: ${sheetAspect}; margin: 0 auto 12px; background: ${pdfMarginMm > 0 ? '#fffbeb' : '#fff'}; padding: ${pdfMarginMm}mm; box-sizing: border-box; box-shadow: 0 6px 20px rgba(15, 23, 42, 0.14); border: 1px solid #cbd5e1; display: flex; align-items: center; justify-content: center; }
      canvas { width: auto !important; height: auto !important; max-width: 100%; max-height: 100%; object-fit: contain; outline: ${pdfMarginMm > 0 ? '1px dashed #0284c7' : 'none'}; }
    }
    @media print { .pdf-sheet { padding: 0 !important; box-shadow: none !important; border: none !important; margin: 0 !important; aspect-ratio: auto !important; width: 100% !important; page-break-after: always; } .pdf-sheet:last-child { page-break-after: auto; } canvas { outline: none !important; } }
    canvas { display: block; width: 100%; height: auto; ${colorFilter} }
  </style>
</head>
<body>
  <div class="orient-pill">${isLandscape ? 'Landscape' : 'Portrait'} &bull; ${job.paperSize || 'A4'} &bull; ${pdfMarginMm <= 0 ? 'No Margin (Nano)' : pdfMarginMm + 'mm Margin'}</div>
  <div id="pages"></div>
  <script type="module">
    import * as pdfjsLib from '/assets/pdfjs/pdf.min.mjs';
    pdfjsLib.GlobalWorkerOptions.workerSrc = '/assets/pdfjs/pdf.worker.min.mjs';
    window.__PRINT_READY__ = false;
    window.__RENDER_DONE_COUNT__ = 0;
    window.__RENDERED_PAGES__ = [];
    try {
      const pdf = await pdfjsLib.getDocument('/api/jobs/${job.id}/file${keyQ}').promise;
      const container = document.getElementById('pages');
      const isSpool = ${isSpool ? 'true' : 'false'};
      const useJpeg = isSpool && (pdf.numPages > 6 || ${Number(job.sizeBytes || 0)} > 4 * 1024 * 1024);
      const maxPreviewPages = isSpool ? pdf.numPages : Math.min(pdf.numPages, 30);
      for (let i = 1; i <= maxPreviewPages; i++) {
        const range = ${JSON.stringify(job.pageRange || 'all')}.trim().toLowerCase();
        if (range && range !== 'all') {
          const allowed = new Set();
          for (const part of range.split(',')) {
            const m = part.trim().match(/^(\\d+)(?:-(\\d+))?$/);
            if (m) {
              const a = parseInt(m[1], 10);
              const b = m[2] ? parseInt(m[2], 10) : a;
              for (let p = Math.min(a, b); p <= Math.max(a, b); p++) allowed.add(p);
            }
          }
          if (allowed.size > 0 && !allowed.has(i)) continue;
        }
        const page = await pdf.getPage(i);
        const baseVp = page.getViewport({ scale: 1.0 });
        const maxSide = Math.max(baseVp.width, baseVp.height);
        const targetMaxPx = isSpool ? 1654 : 1100;
        const scale = Math.min(2.0, Math.max(0.75, targetMaxPx / Math.max(1, maxSide)));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport }).promise;
        if (isSpool) {
          window.__RENDERED_PAGES__.push(
            useJpeg ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL('image/png')
          );
          canvas.width = 0;
          canvas.height = 0;
        } else {
          const wrap = document.createElement('div');
          wrap.className = 'pdf-sheet';
          wrap.appendChild(canvas);
          container.appendChild(wrap);
        }
        window.__RENDER_DONE_COUNT__++;
      }
      window.__PRINT_READY__ = true;
    } catch (e) {
      window.__PRINT_ERROR__ = e?.message || 'PDF render failed';
      window.__PRINT_READY__ = true;
    }
  </script>
</body>
</html>`);
  });

  // Upload from mobile portal (requires valid token) or local desktop tools (token='local')
  app.post('/api/upload/:token', upload.single('file'), async (req, res) => {
    const token = req.params.token;
    const source = token === 'local' ? 'local' : 'qr';
    if (source === 'local' && req.authBlockedError) {
      if (req.file) safeDeleteFile(req.file.path);
      return res.status(403).json({ error: req.authBlockedError, expired: Boolean(req.authExpired) });
    }
    let qrAccount = null;
    if (source !== 'local') {
      const resolved = resolveQrToken(token);
      if (!resolved.valid) {
        if (req.file) safeDeleteFile(req.file.path);
        return res.status(403).json({ error: resolved.reason });
      }
      qrAccount = resolved.account;
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    let effectiveMime = req.file.mimetype;
    if (effectiveMime === 'image/jpg') effectiveMime = 'image/jpeg';
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(effectiveMime)) {
      const ext = path.extname(req.file.originalname || '').toLowerCase();
      if (ext === '.pdf') effectiveMime = 'application/pdf';
      else if (ext === '.png') effectiveMime = 'image/png';
      else if (ext === '.webp') effectiveMime = 'image/webp';
      else if (ext === '.gif') effectiveMime = 'image/gif';
      else effectiveMime = 'image/jpeg';
    }

    const isVerified = verifyUploadedFile(req.file.path, effectiveMime);
    if (!isVerified) {
      safeDeleteFile(req.file.path);
      return res.status(400).json({ error: 'File verification failed: invalid or corrupted PDF/image.' });
    }

    const id = crypto.randomBytes(6).toString('hex');
    const rawCfg = getAppConfig ? getAppConfig() : {};
    const ownerForCfg =
      (source === 'qr' ? qrAccount : req.authAccount) ||
      (accessStore ? accessStore.getAccountById('super-head-admin-root') : null);
    const cfg = resolveEffectiveConfig(rawCfg, ownerForCfg);

    if (source === 'qr' && cfg.requireAccountLogin && accessStore) {
      const auth = accessStore.authenticate(req.body.accountUsername, req.body.accountPassword);
      if (!auth.ok) {
        safeDeleteFile(req.file.path);
        return res.status(403).json({ error: auth.error });
      }
    }

    const copies = Math.max(1, Math.min(99, parseInt(req.body.copies, 10) || 1));
    const colorMode = req.body.colorMode === 'color' ? 'color' : 'bw';
    const duplex =
      req.body.duplex !== undefined
        ? req.body.duplex === 'true' || req.body.duplex === true
        : cfg.defaultDuplex === true;
    const paperSize = ['A4', '4x6', 'Letter', 'Legal', 'A5'].includes(req.body.paperSize)
      ? req.body.paperSize
      : 'A4';
    const orientation = req.body.orientation === 'landscape' ? 'landscape' : 'portrait';
    const pageRange = String(req.body.pageRange || 'all').slice(0, 40);
    const pageMarginMm = Math.max(0, Math.min(20, parseFloat(req.body.pageMarginMm) || 0));
    const toolType = ['idcard', 'passport', 'imgpdf', 'enhancer', 'nup', 'document'].includes(
      req.body.toolType
    )
      ? req.body.toolType
      : 'document';

    // Server-side enforcement of shop's Mobile QR Feature Visibility flags
    if (source === 'qr' && qrAccount?.mobileFeatures) {
      const featureKeyMap = {
        idcard: 'id_card_a4',
        passport: 'passport_photo',
        imgpdf: 'image_to_pdf',
        enhancer: 'smart_doc_enhancer',
        nup: 'multi_page_nup',
      };
      const reqKey = featureKeyMap[toolType];
      if (reqKey && qrAccount.mobileFeatures[reqKey] === false) {
        safeDeleteFile(req.file.path);
        return res.status(403).json({ error: `This tool (${reqKey}) is disabled by the shop owner.` });
      }
    }

    const rawPassCount = parseInt(req.body.passportCount, 10) || 8;
    const passportCount = Math.max(1, Math.min(40, rawPassCount));
    const PRESET_PASSPORT_COUNTS = new Set([5, 6, 8, 10, 12, 15]);
    const isCustomPassport =
      toolType === 'passport' &&
      (req.body.passportCustom === 'true' ||
        req.body.passportCustom === true ||
        !PRESET_PASSPORT_COUNTS.has(passportCount));
    if (isCustomPassport) {
      const targetFlags = qrAccount?.mobileFeatures || req.authAccount?.mobileFeatures || {};
      const isHeadAdminDesktop = source !== 'qr' && req.authAccount?.role === 'head_admin';
      if (!isHeadAdminDesktop && targetFlags.custom_passport_count !== true) {
        safeDeleteFile(req.file.path);
        return res.status(403).json({
          error: 'Custom passport photo count requires Head Admin / Shop approval.',
        });
      }
    }

    const pageCount = await countJobPages(req.file.path, effectiveMime, pageRange);
    const effectiveRatesCfg = qrAccount
      ? {
          ...cfg,
          rateBwPerPage: Number(qrAccount.rateBw ?? cfg.rateBwPerPage ?? 2),
          rateColorPerPage: Number(qrAccount.rateColor ?? cfg.rateColorPerPage ?? 10),
          rateDuplexPerPage: Number(qrAccount.rateDuplex ?? cfg.rateBwPerPage ?? 2),
        }
      : cfg;
    const amountInr = calculateJobAmountInr(
      { colorMode, copies, pageCount, toolType, passportCount, duplex },
      effectiveRatesCfg
    );

    const razorpayActive =
      cfg.paymentMode === 'razorpay' && Boolean(cfg.razorpayKeyId) && Boolean(cfg.razorpayKeySecret);
    const upiActive = cfg.paymentMode === 'upi' && Boolean(cfg.upiId);
    const requiresPayment = source === 'qr' && amountInr > 0 && (razorpayActive || upiActive);

    const job = {
      id,
      originalName: sanitizeText(req.file.originalname || 'document', 120),
      mimeType: effectiveMime,
      sizeBytes: req.file.size,
      filePath: req.file.path,
      colorMode,
      duplex,
      copies,
      paperSize,
      orientation,
      pageRange,
      pageMarginMm,
      pageCount,
      toolType,
      amountInr,
      paymentStatus: requiresPayment ? 'unpaid' : 'not_required',
      paymentId: null,
      razorpayOrderId: null,
      ownerAccountId: qrAccount?.id || (source === 'local' ? req.authAccount?.id || null : null),
      accountUsername: qrAccount?.username
        ? qrAccount.username
        : req.authAccount?.username
        ? req.authAccount.username
        : req.body.accountUsername
        ? sanitizeText(req.body.accountUsername, 60)
        : null,
      customerName: sanitizeText(req.body.customerName || 'Walk-in Customer', 60) || 'Walk-in Customer',
      notes: sanitizeText(req.body.notes || '', 200),
      source,
      verified: true,
      status: requiresPayment ? 'awaiting_payment' : 'pending',
      errorMessage: null,
      createdAt: Date.now(),
      purgedAt: null,
      fileDeleted: false,
    };

    jobs.set(id, job);
    if (accessStore) {
      accessStore.recordPrintLog(job).catch(() => {});
    }
    const serialized = serializeJob(job);
    broadcast('job_added', serialized);

    let upiInfo = null;
    if (requiresPayment && upiActive) {
      const pa = encodeURIComponent(cfg.upiId);
      const pn = encodeURIComponent(resolveBrandDisplayName(cfg.shopName));
      const tn = encodeURIComponent(`Print Job ${id}`);
      const upiUrl = `upi://pay?pa=${pa}&pn=${pn}&am=${amountInr.toFixed(2)}&cu=INR&tn=${tn}`;
      const upiQrDataUrl = await QRCode.toDataURL(upiUrl, { width: 240, margin: 1 });
      upiInfo = { upiUrl, upiQrDataUrl, upiId: cfg.upiId };
    }

    if (!requiresPayment && onJobAdded) {
      setImmediate(() => onJobAdded(serialized));
    }

    res.status(201).json({
      job: serialized,
      paymentRequired: requiresPayment,
      paymentMode: requiresPayment ? cfg.paymentMode : 'off',
      upi: upiInfo,
    });
  });

  app.post('/api/jobs/:id/razorpay-order', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const ownerAcc = accessStore
      ? accessStore.getAccountById(job.ownerAccountId || 'super-head-admin-root')
      : null;
    const cfg = resolveEffectiveConfig(getAppConfig ? getAppConfig() : {}, ownerAcc);
    if (!cfg.razorpayKeyId || !cfg.razorpayKeySecret) {
      return res.status(400).json({ error: 'Razorpay API keys are not configured in Admin Profile.' });
    }

    const amountPaise = Math.max(100, Math.round(job.amountInr * 100));
    const centralGatewayUrl = String(process.env.CENTRAL_SERVER_URL || cfg.centralServerUrl || '')
      .trim()
      .replace(/\/+$/, '');
    const tenantId = ownerAcc?.id || 'super-head-admin-root';
    const tenantToken = ownerAcc?.shopQrToken || ownerAcc?.apiToken || process.env.GATEWAY_MASTER_TOKEN || '';

    try {
      if (centralGatewayUrl && tenantToken) {
        const gwRes = await fetchWithRetry(
          `${centralGatewayUrl}/api/gateway/razorpay/orders`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-tenant-id': tenantId,
              Authorization: `Bearer ${tenantToken}`,
            },
            body: JSON.stringify({
              amountPaise,
              currency: 'INR',
              receipt: `scp_${job.id}`,
              jobId: job.id,
              keyId: cfg.razorpayKeyId,
              keySecret: cfg.razorpayKeySecret,
              notes: { jobId: job.id, fileName: job.originalName },
            }),
          },
          { timeoutMs: 12000, maxRetries: 2, idempotencyKey: `order_${job.id}` }
        );
        const gwData = await gwRes.json().catch(() => ({}));
        if (!gwRes.ok) {
          return res.status(gwRes.status >= 400 && gwRes.status < 500 ? gwRes.status : 502).json({
            error: gwData?.error || 'Central Gateway Razorpay order failed',
          });
        }
        job.razorpayOrderId = gwData.orderId;
        return res.json({
          orderId: gwData.orderId,
          amountPaise: gwData.amountPaise,
          currency: gwData.currency || 'INR',
          keyId: gwData.keyId || cfg.razorpayKeyId,
          shopName: resolveBrandDisplayName(cfg.shopName),
          proxiedViaCentralGateway: true,
        });
      }

      const auth = Buffer.from(`${cfg.razorpayKeyId}:${cfg.razorpayKeySecret}`).toString('base64');
      const rzpRes = await fetchWithRetry(
        'https://api.razorpay.com/v1/orders',
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: amountPaise,
            currency: 'INR',
            receipt: `scp_${job.id}`,
            notes: { jobId: job.id, fileName: job.originalName, tenant_id: tenantId },
          }),
        },
        { timeoutMs: 10000, maxRetries: 2, idempotencyKey: `order_${job.id}` }
      );
      const orderData = await rzpRes.json();
      if (!rzpRes.ok) {
        return res.status(400).json({ error: formatRazorpayOrderError(rzpRes.status, orderData) });
      }
      job.razorpayOrderId = orderData.id;
      gateway.registerOrderTenant(orderData.id, tenantId, job.id);
      res.json({
        orderId: orderData.id,
        amountPaise: orderData.amount,
        currency: orderData.currency,
        keyId: cfg.razorpayKeyId,
        shopName: resolveBrandDisplayName(cfg.shopName),
      });
    } catch (err) {
      res.status(502).json({ error: err?.message || 'Unable to reach Razorpay API' });
    }
  });

  app.post('/api/jobs/:id/razorpay-verify', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const ownerAcc = accessStore
      ? accessStore.getAccountById(job.ownerAccountId || 'super-head-admin-root')
      : null;
    const cfg = resolveEffectiveConfig(getAppConfig ? getAppConfig() : {}, ownerAcc);

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    const valid = verifyRazorpaySignature(
      razorpay_order_id || job.razorpayOrderId,
      razorpay_payment_id,
      razorpay_signature,
      cfg.razorpayKeySecret
    );
    if (!valid) {
      return res.status(400).json({ error: 'Payment signature verification failed.' });
    }

    job.paymentStatus = 'paid';
    job.paymentId = razorpay_payment_id;
    job.status = 'pending';
    const serialized = serializeJob(job);
    broadcast('job_updated', serialized);

    if (onJobAdded) {
      setImmediate(() => onJobAdded(serialized));
    }
    res.json({ verified: true, job: serialized });
  });

  app.post('/api/jobs/:id/pay-credits', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (!accessStore) return res.status(503).json({ error: 'Account store not initialized' });

    const username = req.body?.username || job.accountUsername;
    const result = await accessStore.deductCredits(username, job.amountInr);
    if (!result.ok) return res.status(400).json({ error: result.error });

    job.paymentStatus = 'paid';
    job.paymentId = `credits_${username}`;
    job.status = 'pending';
    const serialized = serializeJob(job);
    broadcast('job_updated', serialized);
    accessStore.recordPrintLog(job).catch(() => {});

    if (onJobAdded) {
      setImmediate(() => onJobAdded(serialized));
    }
    res.json({ job: serialized, remainingCredits: result.remainingCredits });
  });

  app.post('/api/jobs/:id/mark-paid', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Access denied: job belongs to another account.' });
    }

    job.paymentStatus = 'paid';
    job.paymentId = job.paymentId || 'manual_confirmed';
    job.status = 'pending';
    const serialized = serializeJob(job);
    broadcast('job_updated', serialized);

    if (onJobAdded) {
      setImmediate(() => onJobAdded(serialized));
    }
    res.json({ job: serialized });
  });

  app.patch('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Access denied: job belongs to another account.' });
    }

    if (req.body?.copies !== undefined) {
      job.copies = Math.max(1, Math.min(99, parseInt(req.body.copies, 10) || 1));
    }
    if (req.body?.colorMode === 'color' || req.body?.colorMode === 'bw') {
      job.colorMode = req.body.colorMode;
    }
    if (['A4', '4x6', 'Letter', 'Legal', 'A5'].includes(req.body?.paperSize)) {
      job.paperSize = req.body.paperSize;
    }
    if (req.body?.orientation === 'landscape' || req.body?.orientation === 'portrait') {
      job.orientation = req.body.orientation;
    }
    if (req.body?.pageRange !== undefined) {
      job.pageRange = String(req.body.pageRange || 'all').slice(0, 40);
    }
    if (req.body?.pageMarginMm !== undefined) {
      job.pageMarginMm = Math.max(0, Math.min(20, parseFloat(req.body.pageMarginMm) || 0));
    }

    const serialized = serializeJob(job);
    broadcast('job_updated', serialized);
    res.json({ job: serialized });
  });

  app.post('/api/jobs/:id/status', (req, res) => {
    const existing = jobs.get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Job not found' });
    if (!canAccessJob(req, existing)) {
      return res.status(403).json({ error: 'Access denied: job belongs to another account.' });
    }
    const nextStatus = req.body?.status;
    if (!['pending', 'printing', 'printed', 'rejected', 'error'].includes(nextStatus)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const updated = updateJobStatus(req.params.id, nextStatus, req.body?.errorMessage || null);
    if (!updated) return res.status(404).json({ error: 'Job not found' });
    res.json({ job: updated });
  });

  app.delete('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (!canAccessJob(req, job)) {
      return res.status(403).json({ error: 'Access denied: job belongs to another account.' });
    }
    const ownerAccountId = job.ownerAccountId || null;
    safeDeleteFile(job.filePath);
    jobs.delete(req.params.id);
    broadcast('job_removed', { id: req.params.id, ownerAccountId });
    res.json({ deleted: true });
  });

  // Periodic TTL cleanup for abandoned files older than 30 minutes
  const ttlInterval = setInterval(() => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const job of jobs.values()) {
      if (!job.fileDeleted && job.createdAt < cutoff && (job.status === 'printed' || job.status === 'rejected')) {
        job.fileDeleted = safeDeleteFile(job.filePath);
      }
    }
  }, 60 * 1000);
  ttlInterval.unref();

  // Error handler for multer/JSON errors
  app.use((err, _req, res, _next) => {
    res.status(400).json({ error: err.message || 'Request failed' });
  });

  let httpServer = null;

  return {
    app,
    internalPrintKey,
    getJob: (id) => jobs.get(id) || null,
    updateJobStatus,
    syncAccountsNow: () => syncAccountsAndBroadcast({ force: true }),
    start() {
      return new Promise((resolve) => {
        httpServer = app.listen(port, '0.0.0.0', () => {
          httpServer.requestTimeout = 15 * 60 * 1000;
          actualPort = httpServer.address().port;
          resolve({ port: actualPort, lanIp: getLocalLanIp(), token: sessionToken });
        });
      });
    },
    stop() {
      clearInterval(ttlInterval);
      for (const job of jobs.values()) {
        safeDeleteFile(job.filePath);
      }
      for (const res of sseClients.keys()) {
        res.end();
      }
      sseClients.clear();
      return new Promise((resolve) => {
        if (!httpServer) return resolve();
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      });
    },
  };
}

module.exports = {
  createPrintServer,
  getLocalLanIp,
  verifyUploadedFile,
  verifyRazorpaySignature,
  calculateJobAmountInr,
  sanitizePublicConfig,
};
