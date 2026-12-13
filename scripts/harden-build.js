const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { minify } = require('terser');

const ROOT = path.resolve(__dirname, '..');
const BACKUP_DIR = path.join(ROOT, '.build-backup');
const INTEGRITY_PATH = path.join(ROOT, 'integrity.json');
const RUNTIME_ENV_DIR = path.join(ROOT, 'build', 'runtime-env');
const RUNTIME_ENV_FILE = path.join(RUNTIME_ENV_DIR, '.env');

function prepareRuntimeEnvForInstaller() {
  fs.mkdirSync(RUNTIME_ENV_DIR, { recursive: true });
  let supaUrl = String(process.env.SUPABASE_URL || '').trim();
  let supaKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  let jwtSecret = String(process.env.JWT_SECRET || '').trim();

  // Read Supabase cloud sync keys from local .env or Head Admin's %APPDATA%\StudyKart\config.json
  const candidates = [
    path.join(process.env.APPDATA || '', 'StudyKart', 'config.json'),
    path.join(ROOT, 'config.json'),
  ];
  for (const cfgPath of candidates) {
    if (supaUrl && supaKey) break;
    try {
      if (cfgPath && fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (!supaUrl && parsed.supabaseUrl) supaUrl = String(parsed.supabaseUrl).trim();
        if (!supaKey && parsed.supabaseServiceKey) supaKey = String(parsed.supabaseServiceKey).trim();
        if (!jwtSecret && parsed.jwtSecret) jwtSecret = String(parsed.jwtSecret).trim();
      }
    } catch {}
  }

  const lines = [];
  if (supaUrl && supaKey) {
    lines.push(`SUPABASE_URL=${supaUrl}`);
    lines.push(`SUPABASE_SERVICE_ROLE_KEY=${supaKey}`);
  }
  if (jwtSecret) lines.push(`JWT_SECRET=${jwtSecret}`);
  if (lines.length > 0) {
    fs.writeFileSync(RUNTIME_ENV_FILE, `${lines.join('\n')}\n`, 'utf8');
    console.log('[harden-build] Bundled cloud sync .env seed into installer resources.');
  }
}

const JS_TARGETS = [
  'main.js',
  'preload.js',
  'server.js',
  'config.js',
  'win-printer.js',
  'supabase-sync.js',
  'public/app.js',
];

const EXTRA_TARGETS = ['public/upload.html', 'public/index.html', 'public/styles.css'];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function backupFiles(relPaths) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  for (const rel of relPaths) {
    const src = path.join(ROOT, rel);
    const dst = path.join(BACKUP_DIR, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function restoreFiles(relPaths) {
  for (const rel of relPaths) {
    const bak = path.join(BACKUP_DIR, rel);
    const dst = path.join(ROOT, rel);
    if (fs.existsSync(bak)) {
      fs.copyFileSync(bak, dst);
    }
  }
  if (fs.existsSync(INTEGRITY_PATH)) fs.unlinkSync(INTEGRITY_PATH);
  if (fs.existsSync(BACKUP_DIR)) fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  if (fs.existsSync(RUNTIME_ENV_DIR)) fs.rmSync(RUNTIME_ENV_DIR, { recursive: true, force: true });
}

async function hardenAndBuild() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const productName = pkg.build?.productName || 'StudyKart Print QR';
  const version = pkg.version || '1.0.0';
  for (const requiredAsset of ['public/logo.svg', 'public/logo.png', 'build/icon.ico']) {
    if (!fs.existsSync(path.join(ROOT, requiredAsset))) {
      throw new Error(`Missing required branding asset: ${requiredAsset}`);
    }
  }

  const allTargets = [...JS_TARGETS, ...EXTRA_TARGETS];
  backupFiles(allTargets);
  prepareRuntimeEnvForInstaller();

  try {
    console.log('[harden-build] Minifying & hardening JS bundles (sourcemap: false, drop_console: true)...');
    for (const rel of JS_TARGETS) {
      const fullPath = path.join(ROOT, rel);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const result = await minify(raw, {
        sourceMap: false,
        compress: {
          drop_console: true,
          drop_debugger: true,
          dead_code: true,
        },
        mangle: {
          toplevel: rel === 'public/app.js',
        },
        format: {
          comments: false,
        },
      });
      if (result.code) {
        fs.writeFileSync(fullPath, result.code, 'utf8');
      }
    }

    // Also harden inline script in public/upload.html
    const uploadPath = path.join(ROOT, 'public/upload.html');
    const uploadHtml = fs.readFileSync(uploadPath, 'utf8');
    const scriptMatch = uploadHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/i);
    if (scriptMatch) {
      const minifiedInline = await minify(scriptMatch[1], {
        sourceMap: false,
        compress: { drop_console: true, drop_debugger: true },
        mangle: true,
        format: { comments: false },
      });
      if (minifiedInline.code) {
        const hardenedHtml = uploadHtml.replace(
          scriptMatch[0],
          `<script>${minifiedInline.code}</script></body>`
        );
        fs.writeFileSync(uploadPath, hardenedHtml, 'utf8');
      }
    }

    // Generate runtime SHA-256 integrity manifest
    const hashes = {};
    for (const rel of allTargets) {
      hashes[rel] = sha256(fs.readFileSync(path.join(ROOT, rel)));
    }
    fs.writeFileSync(
      INTEGRITY_PATH,
      JSON.stringify({ sourcemap: false, hardenedAt: new Date().toISOString(), files: hashes }, null, 2),
      'utf8'
    );

    console.log('[harden-build] Running electron-builder --win portable nsis...');
    const hasCustomCert = Boolean(process.env.CSC_LINK || process.env.WIN_CSC_LINK || process.env.AZURE_TENANT_ID);
    const builderEnv = { ...process.env };
    if (!hasCustomCert) builderEnv.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    execSync('npx.cmd electron-builder --win portable nsis', {
      cwd: ROOT,
      stdio: 'inherit',
      env: builderEnv,
    });

    const expectedOutputs = [
      path.join(ROOT, 'dist', 'win-unpacked', `${productName}.exe`),
      path.join(ROOT, 'dist', `${productName} ${version}.exe`),
      path.join(ROOT, 'dist', `${productName} Setup ${version}.exe`),
    ];
    for (const outFile of expectedOutputs) {
      if (!fs.existsSync(outFile)) {
        throw new Error(`Expected build artifact not found: ${outFile}`);
      }
    }
    console.log('[harden-build] Production build complete:', expectedOutputs.map((p) => path.relative(ROOT, p)).join(', '));
  } finally {
    restoreFiles(allTargets);
    console.log('[harden-build] Restored clean development workspace files.');
  }
}

hardenAndBuild().catch((err) => {
  console.error('[harden-build] Failed:', err);
  process.exit(1);
});
