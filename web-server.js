const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadDotEnvFile, loadConfig, saveConfig, getEnvSupabaseDefaults } = require('./config');
const { createAccessAndLogStore } = require('./supabase-sync');
const { createPrintServer } = require('./server');

async function startWebServer(options = {}) {
  loadDotEnvFile(path.join(__dirname, '.env'));

  const dataDir =
    options.dataDir ||
    process.env.STUDYKART_DATA_DIR ||
    path.join(os.tmpdir(), 'studykart-web-data');
  fs.mkdirSync(dataDir, { recursive: true });

  const uploadDir = options.uploadDir || path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const configPath = path.join(dataDir, 'config.json');
  const envDefaults = getEnvSupabaseDefaults();

  let currentConfig = loadConfig(configPath);
  if (envDefaults.supabaseUrl || envDefaults.supabaseServiceKey || envDefaults.jwtSecret) {
    currentConfig = saveConfig(configPath, {
      ...(envDefaults.supabaseUrl ? { supabaseUrl: envDefaults.supabaseUrl } : {}),
      ...(envDefaults.supabaseServiceKey ? { supabaseServiceKey: envDefaults.supabaseServiceKey } : {}),
      ...(envDefaults.jwtSecret ? { jwtSecret: envDefaults.jwtSecret } : {}),
    });
  }

  function getAppConfig() {
    const latestEnv = getEnvSupabaseDefaults();
    return {
      ...currentConfig,
      ...(latestEnv.supabaseUrl ? { supabaseUrl: latestEnv.supabaseUrl } : {}),
      ...(latestEnv.supabaseServiceKey ? { supabaseServiceKey: latestEnv.supabaseServiceKey } : {}),
      ...(latestEnv.jwtSecret ? { jwtSecret: latestEnv.jwtSecret } : {}),
    };
  }

  function updateAppConfig(updates) {
    currentConfig = saveConfig(configPath, updates || {});
    return getAppConfig();
  }

  const accessStore = createAccessAndLogStore({
    dataDir,
    getSupabaseConfig: () => {
      const cfg = getAppConfig();
      return {
        supabaseUrl: cfg.supabaseUrl || '',
        supabaseServiceKey: cfg.supabaseServiceKey || '',
      };
    },
  });

  const resolvedPort =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : Number(process.env.PORT || 3000);

  const printServer = createPrintServer({
    uploadDir,
    port: Number.isFinite(resolvedPort) ? resolvedPort : 3000,
    autoDeleteDefault: getAppConfig().autoDelete !== false,
    getAppConfig,
    getPrinters: null,
    updateAppConfig,
    accessStore,
  });

  const started = await printServer.start();
  console.log(`[StudyKart Web] Listening on http://0.0.0.0:${started.port}`);

  let initialCloudSyncLogged = false;
  async function syncFromCloud() {
    try {
      const pullRes = printServer.syncAccountsNow
        ? await printServer.syncAccountsNow()
        : await accessStore.pullAccountsFromSupabase();
      if (
        pullRes?.ok &&
        (!initialCloudSyncLogged ||
          (pullRes.changedAccounts && pullRes.changedAccounts.length > 0) ||
          (pullRes.deletedAccounts && pullRes.deletedAccounts.length > 0))
      ) {
        initialCloudSyncLogged = true;
        console.log(`[StudyKart Web] Synced ${pullRes.count} account(s) from Supabase.`);
      }
      if (accessStore.pullGlobalConfig) {
        const remote = await accessStore.pullGlobalConfig();
        if (remote?.payload && typeof remote.payload === 'object') {
          const safeRemote = { ...remote.payload };
          delete safeRemote.installedAppVersion;
          delete safeRemote.appVersion;
          updateAppConfig(safeRemote);
        }
      }
    } catch (err) {
      console.warn('[StudyKart Web] Cloud sync warning:', err?.message || err);
    }
  }

  await syncFromCloud();

  const syncInterval = setInterval(syncFromCloud, 10 * 1000);
  syncInterval.unref();

  const shutdown = async (signal) => {
    console.log(`[StudyKart Web] Received ${signal}, shutting down cleanly...`);
    clearInterval(syncInterval);
    try {
      await printServer.stop();
    } catch {}
    if (require.main === module) {
      process.exit(0);
    }
  };

  if (require.main === module) {
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }

  return {
    ...started,
    app: printServer.app,
    accessStore,
    stop: async () => {
      clearInterval(syncInterval);
      await printServer.stop();
    },
  };
}

if (require.main === module) {
  startWebServer().catch((err) => {
    console.error('[StudyKart Web] Failed to start:', err);
    process.exit(1);
  });
}

module.exports = { startWebServer };
