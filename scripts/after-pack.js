const fs = require('fs');
const path = require('path');
const ResEdit = require('resedit');

function parseVersionQuad(versionStr = '1.0.0') {
  const parts = String(versionStr)
    .replace(/^v/i, '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((n) => parseInt(n, 10) || 0);
  return [parts[0] || 1, parts[1] || 0, parts[2] || 0, parts[3] || 0];
}

/**
 * Electron-builder afterPack hook: embeds multi-resolution build/icon.ico and
 * Windows PE VersionInfo into the packaged executable using pure-JS resedit,
 * avoiding winCodeSign 7za symlink extraction failures on Windows.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const rootDir = context.packager.projectDir || path.resolve(__dirname, '..');
  const appInfo = context.packager.appInfo;
  const productFilename = appInfo.productFilename || 'StudyKart Print QR';
  const productName = appInfo.productName || 'StudyKart Print QR';
  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  const icoPath = path.join(rootDir, 'build', 'icon.ico');

  if (!fs.existsSync(exePath)) {
    throw new Error(`[after-pack] Target executable not found: ${exePath}`);
  }
  if (!fs.existsSync(icoPath)) {
    throw new Error(`[after-pack] Icon file not found: ${icoPath}`);
  }

  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
  const iconData = iconFile.icons.map((icon) => icon.data);
  const iconGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  if (iconGroups.length > 0) {
    for (const grp of iconGroups) {
      ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
        res.entries,
        grp.id,
        grp.lang,
        iconData
      );
    }
  } else {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, iconData);
  }

  const [vMaj, vMin, vPatch, vBuild] = parseVersionQuad(appInfo.version || '1.0.0');
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const metaStrings = {
    FileDescription: appInfo.description || productName,
    ProductName: productName,
    CompanyName: appInfo.companyName || productName,
    InternalName: productFilename,
    OriginalFilename: `${productFilename}.exe`,
    LegalCopyright: appInfo.copyright || `Copyright © ${new Date().getFullYear()} ${productName}`,
  };

  for (const vi of viList) {
    vi.setFileVersion(vMaj, vMin, vPatch, vBuild, vi.lang);
    vi.setProductVersion(vMaj, vMin, vPatch, vBuild, vi.lang);
    const langs = vi.getAllLanguagesForStringValues();
    if (langs.length > 0) {
      for (const table of langs) {
        vi.setStringValues(table, metaStrings);
      }
    } else {
      vi.setStringValues({ lang: 1033, codepage: 1200 }, metaStrings);
    }
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  console.log(`[after-pack] Embedded icon.ico (${iconData.length} frames) and PE metadata into ${path.basename(exePath)}`);
};
