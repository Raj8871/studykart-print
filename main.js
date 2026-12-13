const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { createPrintServer } = require('./server');
const { printImagesToWindowsPrinter } = require('./win-printer');
const { createAccessAndLogStore } = require('./supabase-sync');
const {
  loadDotEnvFile,
  loadConfig,
  saveConfig,
  classifyPrinterPort,
  pickDefaultPrinterForMode,
} = require('./config');

// Keep userData path consistent with the Windows NSIS installer ($APPDATA\StudyKart)
const fs = require('fs');
const crypto = require('crypto');
app.setName('StudyKart Print QR');
app.setPath('userData', path.join(app.getPath('appData'), 'StudyKart'));
if (process.platform === 'win32') {
  app.setAppUserModelId('com.studykart.desktop');
}

function getWindowIconPath() {
  const icoPath = path.join(__dirname, 'build', 'icon.ico');
  if (fs.existsSync(icoPath)) return icoPath;
  const pngPath = path.join(__dirname, 'public', 'logo.png');
  return fs.existsSync(pngPath) ? pngPath : undefined;
}

// Runtime integrity verification when packaged with integrity.json
(function verifyRuntimeIntegrity() {
  const manifestPath = path.join(__dirname, 'integrity.json');
  if (!fs.existsSync(manifestPath)) return;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const [rel, expectedHash] of Object.entries(manifest.files || {})) {
      const target = path.join(__dirname, rel);
      const actualHash = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
      if (actualHash !== expectedHash) {
        throw new Error(`Integrity mismatch for ${rel}`);
      }
    }
  } catch (err) {
    console.error('Fatal security error:', err?.message || err);
    app.exit(1);
  }
})();
loadDotEnvFile(path.join(app.getPath('userData'), '.env'));
loadDotEnvFile(path.join(process.resourcesPath || __dirname, '.env'));
loadDotEnvFile(path.join(__dirname, '.env'));
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const SEED_CONFIG_PATH = path.join(path.dirname(process.execPath), 'default-config.json');

let mainWindow = null;
let printServer = null;
let accountSyncInterval = null;
let serverPort = 4721;
let cachedPrinters = [];
let appConfig = fs.existsSync(CONFIG_PATH)
  ? loadConfig(CONFIG_PATH)
  : fs.existsSync(SEED_CONFIG_PATH)
  ? saveConfig(CONFIG_PATH, loadConfig(SEED_CONFIG_PATH))
  : loadConfig(CONFIG_PATH);

const accessStore = createAccessAndLogStore({
  dataDir: app.getPath('userData'),
  getSupabaseConfig: () => appConfig,
});

function getWindowsPrinterPorts() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({});
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-Printer | Select-Object Name,PortName,PrinterStatus,WorkOffline | ConvertTo-Json',
      ],
      { timeout: 10000 },
      (err, stdout) => {
        if (err || !stdout) return resolve({});
        try {
          const parsed = JSON.parse(stdout);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          const map = {};
          for (const item of list) {
            if (item?.Name) {
              const rawStatus = String(item.PrinterStatus || '').toLowerCase();
              let hardwareStatus = 'Online';
              if (item.WorkOffline || rawStatus.includes('offline')) hardwareStatus = 'Offline';
              else if (rawStatus.includes('paperout') || rawStatus.includes('paper out')) hardwareStatus = 'Paper Out';
              else if (rawStatus.includes('dooropen') || rawStatus.includes('cover')) hardwareStatus = 'Cover Open';
              else if (rawStatus.includes('error') || rawStatus.includes('jam')) hardwareStatus = 'Error';
              map[item.Name] = {
                portName: item.PortName || '',
                online: hardwareStatus === 'Online',
                hardwareStatus,
              };
            }
          }
          resolve(map);
        } catch {
          resolve({});
        }
      }
    );
  });
}

async function detectPrintersWithPorts() {
  if (!mainWindow || mainWindow.isDestroyed()) return cachedPrinters;
  try {
    const [electronPrinters, portMap] = await Promise.all([
      mainWindow.webContents.getPrintersAsync(),
      getWindowsPrinterPorts(),
    ]);

    cachedPrinters = (electronPrinters || []).map((p) => {
      const info = portMap[p.name] || {};
      const portName = info.portName || '';
      const kind = classifyPrinterPort(portName, p.name);
      return {
        name: p.name,
        displayName: p.displayName || p.name,
        isDefault: Boolean(p.isDefault),
        portName,
        online: info.online !== undefined ? info.online : true,
        hardwareStatus: info.hardwareStatus || 'Online',
        kind,
      };
    });

    // Auto-bind default USB or LAN printer when setup chose a mode without explicit printer yet
    if (appConfig.setupCompleted && (!appConfig.bwPrinter || !appConfig.colorPrinter)) {
      const autoMatched = pickDefaultPrinterForMode(cachedPrinters, appConfig.connectionMode);
      if (autoMatched) {
        appConfig = saveConfig(CONFIG_PATH, {
          bwPrinter: appConfig.bwPrinter || autoMatched,
          colorPrinter: appConfig.colorPrinter || autoMatched,
        });
      }
    }

    return cachedPrinters;
  } catch {
    return cachedPrinters;
  }
}

async function renderPdfPagesToTempPngs(jobId) {
  const renderWin = new BrowserWindow({
    show: false,
    width: 1000,
    height: 1400,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    const keyParam = printServer?.internalPrintKey
      ? `&internalKey=${encodeURIComponent(printServer.internalPrintKey)}`
      : '';
    const printUrl = `http://127.0.0.1:${serverPort}/api/jobs/${encodeURIComponent(jobId)}/print-view?spool=1${keyParam}`;
    await renderWin.loadURL(printUrl);

    const dataUrls = await renderWin.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        let lastProgress = -1;
        let lastActivityAt = Date.now();
        const startedAt = Date.now();
        const check = () => {
          const curProgress = Number(window.__RENDER_DONE_COUNT__ || 0);
          if (curProgress !== lastProgress) {
            lastProgress = curProgress;
            lastActivityAt = Date.now();
          }
          if (window.__PRINT_ERROR__) return reject(new Error(window.__PRINT_ERROR__));
          if (window.__PRINT_READY__) return resolve(window.__RENDERED_PAGES__ || []);
          const now = Date.now();
          if (now - lastActivityAt > 35000 || now - startedAt > 180000) {
            return reject(new Error('PDF rendering timed out'));
          }
          setTimeout(check, 80);
        };
        check();
      })
    `);

    const tempFiles = [];
    for (let i = 0; i < dataUrls.length; i++) {
      const url = dataUrls[i];
      const isJpg = url.startsWith('data:image/jpeg');
      const base64 = url.replace(/^data:image\/(?:png|jpeg);base64,/, '');
      const tempImg = path.join(os.tmpdir(), `scp-page-${jobId}-${i}.${isJpg ? 'jpg' : 'png'}`);
      fs.writeFileSync(tempImg, Buffer.from(base64, 'base64'));
      tempFiles.push(tempImg);
    }
    return tempFiles;
  } finally {
    if (!renderWin.isDestroyed()) {
      renderWin.close();
    }
  }
}

async function executePrintJob({
  id,
  colorMode = 'bw',
  copies = 1,
  paperSize = '',
  orientation = '',
  printerName = '',
}) {
  if (!printServer) return { success: false, error: 'Server not initialized' };

  const job = printServer.getJob(id);
  if (!job || job.fileDeleted || !fs.existsSync(job.filePath)) {
    return { success: false, error: 'Print file is no longer available' };
  }

  if (!cachedPrinters.length) {
    await detectPrintersWithPorts();
  }

  let resolvedPrinter = printerName;
  if (!resolvedPrinter) {
    resolvedPrinter = colorMode === 'color' ? appConfig.colorPrinter : appConfig.bwPrinter;
  }
  if (!resolvedPrinter && appConfig.setupCompleted) {
    resolvedPrinter = pickDefaultPrinterForMode(cachedPrinters, appConfig.connectionMode);
  }

  printServer.updateJobStatus(id, 'printing');

  // Native Windows PrintDocument spooler (fast, silent, reliable for USB & LAN printers)
  if (resolvedPrinter && process.platform === 'win32') {
    const tempFilesToClean = [];
    try {
      let imagePaths = [];
      if (job.mimeType === 'application/pdf') {
        imagePaths = await renderPdfPagesToTempPngs(id);
        tempFilesToClean.push(...imagePaths);
      } else {
        imagePaths = [job.filePath];
      }

      const resolvedPaper = paperSize || job.paperSize || 'A4';
      const resolvedOrient = (orientation || job.orientation) === 'landscape' ? 'landscape' : 'portrait';
      const printResult = await printImagesToWindowsPrinter({
        imagePaths,
        printerName: resolvedPrinter,
        copies,
        colorMode,
        duplex: job.duplex === true,
        paperSize: resolvedPaper,
        orientation: resolvedOrient,
        pageMarginMm: Number(job.pageMarginMm ?? 0),
      });

      if (printResult.success) {
        printServer.updateJobStatus(id, 'printed');
      } else {
        printServer.updateJobStatus(id, 'error', printResult.error || 'Windows print failed');
      }
      return printResult;
    } catch (err) {
      const message = err?.message || 'Print failed';
      printServer.updateJobStatus(id, 'error', message);
      return { success: false, error: message };
    } finally {
      for (const f of tempFilesToClean) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          // Ignore temp cleanup errors
        }
      }
    }
  }

  // Fallback: visible Print Dialog when user explicitly selects "System Print Dialog"
  const printWin = new BrowserWindow({
    show: true,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    width: 900,
    height: 700,
    icon: getWindowIconPath(),
    title: 'StudyKart Print QR — Print Preview',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    const keyQ = printServer?.internalPrintKey
      ? `?internalKey=${encodeURIComponent(printServer.internalPrintKey)}`
      : '';
    const printUrl = `http://127.0.0.1:${serverPort}/api/jobs/${encodeURIComponent(id)}/print-view${keyQ}`;
    await printWin.loadURL(printUrl);

    await printWin.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (window.__PRINT_READY__ || Date.now() - start > 15000) return resolve(true);
          setTimeout(check, 60);
        };
        check();
      })
    `);

    const printResult = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve({ success: false, error: 'Printer dialog timed out after 30s' });
      }, 30000);

      const dialogLandscape = (orientation || job.orientation) === 'landscape';
      printWin.webContents.print(
        {
          silent: false,
          printBackground: true,
          margins: { marginType: 'none' },
          landscape: dialogLandscape,
          deviceName: '',
          copies: Math.max(1, Number(copies) || 1),
          color: colorMode === 'color',
        },
        (success, failureReason) => {
          clearTimeout(timer);
          resolve({ success, error: failureReason || null });
        }
      );
    });

    if (printResult.success) {
      printServer.updateJobStatus(id, 'printed');
    } else if (printResult.error && printResult.error !== 'cancelled') {
      printServer.updateJobStatus(id, 'error', printResult.error);
    } else {
      printServer.updateJobStatus(id, 'pending');
    }

    return printResult;
  } catch (err) {
    const message = err?.message || 'Print failed';
    printServer.updateJobStatus(id, 'error', message);
    return { success: false, error: message };
  } finally {
    if (!printWin.isDestroyed()) {
      printWin.close();
    }
  }
}

// Serialize auto-print queue so multiple rapid QR uploads don't race
let autoPrintChain = Promise.resolve();

function handleVerifiedUpload(job) {
  if (!appConfig.autoPrint) return;

  autoPrintChain = autoPrintChain.then(async () => {
    await detectPrintersWithPorts();
    const targetPrinter =
      (job.colorMode === 'color' ? appConfig.colorPrinter : appConfig.bwPrinter) ||
      pickDefaultPrinterForMode(cachedPrinters, appConfig.connectionMode);

    const printerObj = cachedPrinters.find((p) => p.name === targetPrinter);
    if (!targetPrinter || !printerObj || printerObj.online === false) {
      const reason = printerObj && printerObj.hardwareStatus && printerObj.hardwareStatus !== 'Online'
        ? `Printer ${printerObj.hardwareStatus}: ${targetPrinter} is not ready.`
        : 'Printer is offline or not connected. Please connect printer and click Print.';
      printServer?.updateJobStatus?.(job.id, 'error', reason);
      return;
    }

    await executePrintJob({
      id: job.id,
      colorMode: job.colorMode,
      copies: job.copies,
      paperSize: job.paperSize || 'A4',
      orientation: job.orientation || 'portrait',
      printerName: targetPrinter,
    });
  });
}

async function startBackend() {
  if (accessStore?.pullAccountsFromSupabase) {
    await Promise.race([
      accessStore.pullAccountsFromSupabase().catch(() => {}),
      new Promise((r) => setTimeout(r, 2500)),
    ]);
  }
  const uploadDir = path.join(app.getPath('temp'), 'nearbyprint-uploads');
  const serverOpts = {
    uploadDir,
    autoDeleteDefault: appConfig.autoDelete,
    accessStore,
    getAppConfig: () => appConfig,
    getPrinters: () => detectPrintersWithPorts(),
    updateAppConfig: async (updates) => {
      appConfig = saveConfig(CONFIG_PATH, updates);
      return appConfig;
    },
    onJobAdded: handleVerifiedUpload,
  };

  printServer = createPrintServer({ ...serverOpts, port: 4721 });
  try {
    const info = await printServer.start();
    serverPort = info.port;
  } catch {
    printServer = createPrintServer({ ...serverOpts, port: 0 });
    const info = await printServer.start();
    serverPort = info.port;
  }
  if (accountSyncInterval) clearInterval(accountSyncInterval);
  accountSyncInterval = setInterval(() => {
    printServer?.syncAccountsNow?.().catch(() => {});
  }, 10 * 1000);
  accountSyncInterval.unref();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1000,
    minHeight: 700,
    icon: getWindowIconPath(),
    title: 'StudyKart Print QR',
    backgroundColor: '#F4F7F9',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadURL(`http://127.0.0.1:${serverPort}/`);

  mainWindow.webContents.on('did-finish-load', () => {
    detectPrintersWithPorts();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('get-app-version', () => app.getVersion());
ipcMain.handle('launch-installer-update', async (_event, url) => {
  const safe = String(url || '').trim();
  if (/^https:\/\//i.test(safe)) {
    await shell.openExternal(safe);
    return { opened: true };
  }
  return { opened: false, error: 'Only HTTPS update URLs are allowed.' };
});
ipcMain.handle('get-printers', async () => detectPrintersWithPorts());
ipcMain.handle('get-config', async () => appConfig);
ipcMain.handle('save-config', async (_event, updates) => {
  appConfig = saveConfig(CONFIG_PATH, updates || {});
  if (appConfig.setupCompleted && (!appConfig.bwPrinter || !appConfig.colorPrinter)) {
    await detectPrintersWithPorts();
  }
  return appConfig;
});

ipcMain.handle('print-job', async (_event, payload) => executePrintJob(payload));

app.whenReady().then(async () => {
  await startBackend();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', async () => {
  if (accountSyncInterval) {
    clearInterval(accountSyncInterval);
    accountSyncInterval = null;
  }
  if (printServer) {
    await printServer.stop();
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
