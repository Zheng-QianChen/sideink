import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MarkReviewProtocolStore } from '../../core/src/index.js';

const execFileAsync = promisify(execFile);

export interface RasterizePdfResult {
  ok: boolean;
  pngAbsPath?: string;
  toolUsed?: string;
  error?: string;
}

/**
 * Lazy zero-bloat `.pdf` vector figure rasterizer (M2):
 * Probes local CLI tools (`pdftoppm` from Poppler/TeX Live/MiKTeX, `mutool`, `gs`, macOS `sips`) on demand
 * and caches the rendered PNG in `.markreview/local/pdf-cache/<sha256>.png`.
 * Keeps the VSIX completely free of multi-megabyte PDF.js / WASM binaries!
 */
export async function rasterizeVectorPdfFigure(
  pdfAbsPath: string,
  store: MarkReviewProtocolStore,
): Promise<RasterizePdfResult> {
  const hashInfo = store.computeImageHashFast(pdfAbsPath);
  if (!hashInfo) {
    return { ok: false, error: `PDF figure not found: ${pdfAbsPath}` };
  }

  const cacheDir = path.join(store.localDir, 'pdf-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const targetPng = path.join(cacheDir, `${hashInfo.sha256.slice(0, 24)}.png`);
  if (fs.existsSync(targetPng) && fs.statSync(targetPng).size > 64) {
    return { ok: true, pngAbsPath: targetPng, toolUsed: 'cache' };
  }

  const outPrefix = path.join(cacheDir, `${hashInfo.sha256.slice(0, 24)}_tmp`);
  const candidates: Array<{
    name: string;
    run: () => Promise<string | null>;
  }> = [
    {
      name: 'pdftoppm',
      run: async () => {
        await execFileAsync('pdftoppm', ['-png', '-r', '180', '-singlefile', '-f', '1', '-l', '1', pdfAbsPath, outPrefix], {
          timeout: 15_000,
        });
        const generated = `${outPrefix}.png`;
        if (fs.existsSync(generated)) {
          fs.renameSync(generated, targetPng);
          return targetPng;
        }
        return null;
      },
    },
    {
      name: 'mutool',
      run: async () => {
        await execFileAsync('mutool', ['draw', '-F', 'png', '-r', '180', '-o', targetPng, pdfAbsPath, '1'], {
          timeout: 15_000,
        });
        return fs.existsSync(targetPng) ? targetPng : null;
      },
    },
    {
      name: process.platform === 'win32' ? 'gswin64c' : 'gs',
      run: async () => {
        const bin = process.platform === 'win32' ? 'gswin64c' : 'gs';
        await execFileAsync(
          bin,
          ['-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=png16m', '-r180', '-dFirstPage=1', '-dLastPage=1', `-sOutputFile=${targetPng}`, pdfAbsPath],
          { timeout: 15_000 },
        );
        return fs.existsSync(targetPng) ? targetPng : null;
      },
    },
  ];

  if (process.platform === 'darwin') {
    candidates.push({
      name: 'sips',
      run: async () => {
        await execFileAsync('sips', ['-s', 'format', 'png', pdfAbsPath, '--out', targetPng], { timeout: 15_000 });
        return fs.existsSync(targetPng) ? targetPng : null;
      },
    });
  }

  for (const c of candidates) {
    try {
      const out = await c.run();
      if (out && fs.existsSync(out)) {
        return { ok: true, pngAbsPath: out, toolUsed: c.name };
      }
    } catch {
      // probe next available tool
    }
  }

  const installHint =
    process.platform === 'win32'
      ? 'Install Poppler (`winget install oschwartz10612.Poppler`) or TeX Live / MiKTeX (`pdftoppm`), or Ghostscript.'
      : process.platform === 'darwin'
        ? 'Install Poppler (`brew install poppler`) or use built-in `sips`.'
        : 'Install Poppler (`sudo apt install poppler-utils`) or MuPDF (`mupdf-tools`).';

  return {
    ok: false,
    error: `Vector PDF figure requires a local PDF rasterizer (pdftoppm / mutool / gs) to keep VSIX lightweight. ${installHint}`,
  };
}
