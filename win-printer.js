const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Prints one or more image files (PNG/JPG/GIF) directly to a Windows printer
 * using .NET System.Drawing.Printing.PrintDocument (bypasses Chromium print hang).
 */
function printImagesToWindowsPrinter({
  imagePaths,
  printerName,
  copies = 1,
  colorMode = 'bw',
  duplex = true,
  paperSize = 'A4',
  orientation = 'portrait',
  pageMarginMm = 0,
  printToFilePath = '',
}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve({ success: false, error: 'Native PrintDocument is Windows-only' });
    }
    if (!Array.isArray(imagePaths) || imagePaths.length === 0) {
      return resolve({ success: false, error: 'No pages to print' });
    }

    const tempScriptPath = path.join(
      os.tmpdir(),
      `scp-print-${Date.now()}-${Math.random().toString(16).slice(2)}.ps1`
    );

    const escapedPaths = imagePaths.map((p) => `'${p.replace(/'/g, "''")}'`).join(', ');
    const safePrinter = String(printerName || '').replace(/'/g, "''");
    const safePrintToFile = String(printToFilePath || '').replace(/'/g, "''");
    const isColor = colorMode === 'color' ? '$true' : '$false';
    const copyCount = Math.max(1, Math.min(99, Number(copies) || 1));
    const clampedMarginMm = Math.max(0, Math.min(20, Number(pageMarginMm) || 0));
    const marginH = Math.round((clampedMarginMm / 25.4) * 100);

    const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$files = @(${escapedPaths})
$doc = New-Object System.Drawing.Printing.PrintDocument
$doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController
$doc.OriginAtMargins = $false
$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(${marginH}, ${marginH}, ${marginH}, ${marginH})
$doc.PrinterSettings.PrinterName = '${safePrinter}'
if (-not $doc.PrinterSettings.IsValid) {
  throw "Printer not found or unavailable: ${safePrinter}"
}
$doc.PrinterSettings.Copies = ${copyCount}
$doc.DefaultPageSettings.Color = ${isColor}
if ($doc.PrinterSettings.CanDuplex) {
  $doc.PrinterSettings.Duplex = ${
    duplex
      ? '[System.Drawing.Printing.Duplex]::Vertical'
      : '[System.Drawing.Printing.Duplex]::Simplex'
  }
}

${
  safePrintToFile
    ? `$doc.PrinterSettings.PrintToFile = $true\n$doc.PrinterSettings.PrintFileName = '${safePrintToFile}'`
    : ''
}

$targetPaper = '${paperSize}'
foreach ($ps in $doc.PrinterSettings.PaperSizes) {
  if ($targetPaper -eq '4x6' -and ($ps.PaperName -match '4x6|4 x 6|100x150|KG')) {
    $doc.DefaultPageSettings.PaperSize = $ps
    break
  }
  elseif ($targetPaper -eq 'A4' -and $ps.Kind -eq [System.Drawing.Printing.PaperKind]::A4) {
    $doc.DefaultPageSettings.PaperSize = $ps
    break
  }
  elseif ($targetPaper -eq 'A5' -and $ps.Kind -eq [System.Drawing.Printing.PaperKind]::A5) {
    $doc.DefaultPageSettings.PaperSize = $ps
    break
  }
  elseif ($targetPaper -eq 'Letter' -and $ps.Kind -eq [System.Drawing.Printing.PaperKind]::Letter) {
    $doc.DefaultPageSettings.PaperSize = $ps
    break
  }
  elseif ($targetPaper -eq 'Legal' -and $ps.Kind -eq [System.Drawing.Printing.PaperKind]::Legal) {
    $doc.DefaultPageSettings.PaperSize = $ps
    break
  }
}
$wantLandscape = ${orientation === 'landscape' ? '$true' : '$false'}
$doc.DefaultPageSettings.Landscape = $wantLandscape
$doc.add_QueryPageSettings({
  param($s, $q)
  $q.PageSettings.Landscape = $wantLandscape
  $q.PageSettings.Margins = New-Object System.Drawing.Printing.Margins(${marginH}, ${marginH}, ${marginH}, ${marginH})
})

$script:pageIndex = 0
$doc.add_PrintPage({
  param($sender, $e)
  $file = $files[$script:pageIndex]
  $img = [System.Drawing.Image]::FromFile($file)
  try {
    $pb = $e.PageBounds
    if ($wantLandscape -and ($pb.Height -gt $pb.Width)) {
      $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone)
    }
    if (${marginH} -le 0) {
      $bounds = $pb
    } else {
      $mH = ${marginH}
      $bounds = New-Object System.Drawing.Rectangle(($pb.Left + $mH), ($pb.Top + $mH), [Math]::Max(10, $pb.Width - 2 * $mH), [Math]::Max(10, $pb.Height - 2 * $mH))
    }
    $ratioX = $bounds.Width / $img.Width
    $ratioY = $bounds.Height / $img.Height
    $ratio = [Math]::Min($ratioX, $ratioY)
    $drawW = [int]([Math]::Round($img.Width * $ratio))
    $drawH = [int]([Math]::Round($img.Height * $ratio))
    $drawX = [int]($bounds.X + ($bounds.Width - $drawW) / 2)
    $drawY = [int]($bounds.Y + ($bounds.Height - $drawH) / 2)
    $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $e.Graphics.DrawImage($img, $drawX, $drawY, $drawW, $drawH)
  } finally {
    $img.Dispose()
  }
  $script:pageIndex++
  $e.HasMorePages = ($script:pageIndex -lt $files.Count)
})

try {
  $doc.Print()
} finally {
  $doc.Dispose()
}
`;

    fs.writeFileSync(tempScriptPath, psScript, 'utf8');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tempScriptPath],
      { timeout: 300000 },
      (err, _stdout, stderr) => {
        try {
          fs.unlinkSync(tempScriptPath);
        } catch {
          // Ignore cleanup errors
        }
        if (err) {
          const msg = (stderr || err.message || 'Windows print failed').trim().split('\n')[0];
          return resolve({ success: false, error: msg });
        }
        resolve({ success: true, error: null });
      }
    );
  });
}

module.exports = { printImagesToWindowsPrinter };
