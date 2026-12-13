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

  const exact = printers.find((p) => p.kind === targetKind && p.online !== false);
  if (exact) return exact.name;

  const exactAny = printers.find((p) => p.kind === targetKind);
  if (exactAny) return exactAny.name;

  const nonVirtual = printers.find((p) => p.kind !== 'virtual' && p.online !== false) || printers.find((p) => p.kind !== 'virtual');
  if (nonVirtual) return nonVirtual.name;

  return '';
}

/**
 * Resolves physical Windows printer connectivity using Get-Printer flags + PnP Present/Status.
 */
function resolveWindowsPrinterStatus(item, pnpDevices = []) {
  const name = String(item?.Name || '').trim();
  const portName = String(item?.PortName || '').trim();
  const portUpper = portName.toUpperCase();
  const statusVal = item?.PrinterStatus;
  const rawStatus = String(statusVal ?? '').toLowerCase();

  let hardwareStatus = 'Online';
  if (item?.WorkOffline === true || rawStatus.includes('offline') || statusVal === 7 || statusVal === 128) {
    hardwareStatus = 'Offline';
  } else if (rawStatus.includes('paperout') || rawStatus.includes('paper out') || statusVal === 5 || statusVal === 16) {
    hardwareStatus = 'Paper Out';
  } else if (rawStatus.includes('dooropen') || rawStatus.includes('cover') || statusVal === 4194304) {
    hardwareStatus = 'Cover Open';
  } else if (
    rawStatus.includes('error') ||
    rawStatus.includes('jam') ||
    statusVal === 2 ||
    statusVal === 4 ||
    statusVal === 8
  ) {
    hardwareStatus = 'Error';
  }

  // Verify physical USB/DOT4 cable presence via Windows PnP device list
  if (hardwareStatus === 'Online' && (portUpper.startsWith('USB') || portUpper.startsWith('DOT4'))) {
    const pnpList = Array.isArray(pnpDevices) ? pnpDevices : [];
    const nameLower = name.toLowerCase().replace(/\s*\(copy\s*\d+\)\s*$/i, '').trim();
    const matchedPnp = pnpList.find((d) => {
      const inst = String(d?.InstanceId || '').toUpperCase();
      const friendly = String(d?.FriendlyName || '').toLowerCase().trim();
      return (
        (portUpper && inst.includes(portUpper)) ||
        (friendly && nameLower && (nameLower.includes(friendly) || friendly.includes(nameLower)))
      );
    });
    if (!matchedPnp || matchedPnp.Present !== true || String(matchedPnp.Status || '').toUpperCase() !== 'OK') {
      hardwareStatus = 'Offline';
    }
  }

  return {
    portName,
    online: hardwareStatus === 'Online',
    hardwareStatus,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  loadDotEnvFile,
  getEnvSupabaseDefaults,
  loadConfig,
  saveConfig,
  classifyPrinterPort,
  pickDefaultPrinterForMode,
  resolveWindowsPrinterStatus,
};
