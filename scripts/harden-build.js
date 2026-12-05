const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { minify } = require('terser');

const ROOT = path.resolve(__dirname, '..');
const BACKUP_DIR = path.join(ROOT, '.build-backup');
const INTEGRITY_PATH = path.join(ROOT, 'integrity.json');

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
}

async function hardenAndBuild() {
  const allTargets = [...JS_TARGETS, ...EXTRA_TARGETS];
  backupFiles(allTargets);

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
    execSync('npx.cmd electron-builder --win portable nsis', {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
    });
    console.log('[harden-build] Production build complete!');
  } finally {
    restoreFiles(allTargets);
    console.log('[harden-build] Restored clean development workspace files.');
  }
}

hardenAndBuild().catch((err) => {
  console.error('[harden-build] Failed:', err);
  process.exit(1);
});
