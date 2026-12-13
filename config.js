const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG = {
  setupCompleted: false,
  connectionMode: 'usb', // 'usb' | 'lan'
  autoPrint: true,
  autoDelete: true,
  bwPrinter: '',
  colorPrinter: '',
  shopName: 'StudyKart Print QR',
  qrTagline: 'Scan & Print Instantly • Fast, Private & Auto-Deleted',
  paymentMode: 'off', // 'off' | 'razorpay' | 'upi'
  razorpayKeyId: '',
  razorpayKeySecret: '',
  upiId: '',
  rateBwPerPage: 2,
  rateColorPerPage: 10,
  rateSpecialSheet: 20,
  ratePassport6: 30,
  ratePassport8: 40,
  ratePassport12: 50,
  requireAccountLogin: false,
  defaultDuplex: false,
  adminSupportPhone: '7835894055',
  adminSupportWhatsapp: '7835894055',
  adminSupportEmail: 'rajan88711@gmail.com',
  adminSupportUpi: '',
  adminRenewalNote: 'Contact Head Admin to pay your renewal fee and reactivate your subscription.',
  subscriptionMonthlyFeeInr: 499,
  subscriptionRenewalDays: 30,
  subscriptionRazorpayEnabled: false,
  subscriptionRazorpayKeyId: '',
  subscriptionRazorpayKeySecret: '',
  installedAppVersion: '',
  latestAppVersion: '',
  updateReleaseNotes: '',
  updateDownloadUrl: '',
  updateReleasedAt: '',
  versionHistory: [],
  theme: {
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
    loaderLabel: 'Loading StudyKart Print QR...',
  },
  supabaseUrl: '',
  supabaseServiceKey: '',
  jwtSecret: '',
};

/**
 * Loads key=value pairs from a .env file into process.env (without overwriting existing vars).
 */
function loadDotEnvFile(envPath) {
  try {
    if (!envPath || !fs.existsSync(envPath)) return false;
    const raw = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function getEnvSupabaseDefaults() {
  const url = String(process.env.SUPABASE_URL || '').trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const jwt = String(process.env.JWT_SECRET || '').trim();
  return {
    supabaseUrl: url,
    supabaseServiceKey: key,
    jwtSecret: jwt,
    fromEnv: Boolean(url && key),
  };
}

/**
 * Loads persisted app configuration from disk, merging with defaults and local env vars.
 */
function loadConfig(configPath) {
  const envDefaults = getEnvSupabaseDefaults();
  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        supabaseUrl: parsed.supabaseUrl || envDefaults.supabaseUrl,
        supabaseServiceKey: parsed.supabaseServiceKey || envDefaults.supabaseServiceKey,
        jwtSecret: parsed.jwtSecret || envDefaults.jwtSecret,
        connectionMode: parsed.connectionMode === 'lan' ? 'lan' : 'usb',
        autoPrint: parsed.autoPrint !== undefined ? Boolean(parsed.autoPrint) : DEFAULT_CONFIG.autoPrint,
        autoDelete: parsed.autoDelete !== undefined ? Boolean(parsed.autoDelete) : DEFAULT_CONFIG.autoDelete,
        setupCompleted: Boolean(parsed.setupCompleted),
        paymentMode: ['off', 'razorpay', 'upi'].includes(parsed.paymentMode) ? parsed.paymentMode : 'off',
        rateBwPerPage: Math.max(0, Number(parsed.rateBwPerPage) || DEFAULT_CONFIG.rateBwPerPage),
        rateColorPerPage: Math.max(0, Number(parsed.rateColorPerPage) || DEFAULT_CONFIG.rateColorPerPage),
        rateSpecialSheet: Math.max(0, Number(parsed.rateSpecialSheet) || DEFAULT_CONFIG.rateSpecialSheet),
        ratePassport6: Math.max(0, Number(parsed.ratePassport6) || DEFAULT_CONFIG.ratePassport6),
        ratePassport8: Math.max(0, Number(parsed.ratePassport8) || DEFAULT_CONFIG.ratePassport8),
        ratePassport12: Math.max(0, Number(parsed.ratePassport12) || DEFAULT_CONFIG.ratePassport12),
      };
    }
  } catch {
    // Fall back to default configuration on corrupt JSON
  }
  return {
    ...DEFAULT_CONFIG,
    supabaseUrl: envDefaults.supabaseUrl,
    supabaseServiceKey: envDefaults.supabaseServiceKey,
    jwtSecret: envDefaults.jwtSecret,
  };
}

/**
 * Saves app configuration to disk cleanly.
 */
function saveConfig(configPath, updates) {
  const current = loadConfig(configPath);
  const next = {
    ...current,
    ...updates,
    connectionMode: (updates.connectionMode ?? current.connectionMode) === 'lan' ? 'lan' : 'usb',
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/**
 * Classifies a Windows printer port into 'usb', 'lan', or 'virtual'.
 */
function classifyPrinterPort(portName = '', name = '') {
  const port = String(portName).toUpperCase();
  const label = String(name).toLowerCase();

  if (
    port.startsWith('PORTPROMPT') ||
    port.startsWith('NUL') ||
    port.startsWith('SHRFAX') ||
    port.startsWith('FILE:') ||
    label.includes('onenote') ||
    label.includes('print to pdf') ||
    label.includes('xps document') ||
    label.includes('fax')
  ) {
    return 'virtual';
  }
  if (port.startsWith('USB') || port.startsWith('DOT4')) {
    return 'usb';
  }
  if (
    port.startsWith('WSD') ||
    port.startsWith('IP_') ||
    port.startsWith('TCP') ||
    /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(port)
  ) {
    return 'lan';
  }
  return 'local';
}

/**
 * Picks the best matching printer name for the configured mode ('usb' or 'lan').
 */
function pickDefaultPrinterForMode(printers, mode) {
  if (!Array.isArray(printers) || printers.length === 0) return '';
  const targetKind = mode === 'lan' ? 'lan' : 'usb';

  const exact = printers.find((p) => p.kind === targetKind);
  if (exact) return exact.name;

  const nonVirtual = printers.find((p) => p.kind !== 'virtual');
  if (nonVirtual) return nonVirtual.name;

  return '';
}

module.exports = {
  DEFAULT_CONFIG,
  loadDotEnvFile,
  getEnvSupabaseDefaults,
  loadConfig,
  saveConfig,
  classifyPrinterPort,
  pickDefaultPrinterForMode,
};
