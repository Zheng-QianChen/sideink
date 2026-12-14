import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SideinkProtocolStore } from '../../core/src/index.js';

const execFileAsync = promisify(execFile);

export interface RasterizePdfResult {
  ok: boolean;
  pngAbsPath?: string;
  toolUsed?: string;
  error?: string;
}

function buildAugmentedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.platform === 'darwin') {
    const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/Library/TeX/texbin'];
    const cur = env.PATH || '';
    env.PATH = [...extra, cur].filter(Boolean).join(':');
  }
  return env;
}

/**
 * Lazy zero-bloat `.pdf` vector figure rasterizer (P0-6 hardened):
 * - Strictly `execFile` (zero shell interpolation / command injection)
 * - Default tool chain: `pdftoppm` -> `mutool` -> macOS `sips` (no Ghostscript in default chain)
 * - Supports multi-page `\includegraphics[page=N]` and keys cache by `<sha256>_<tool>_p<page>_r180.png`
 * - Augments macOS PATH for `/opt/homebrew/bin` & `/Library/TeX/texbin`
 */
export async function rasterizeVectorPdfFigure(
  pdfAbsPath: string,
  store: SideinkProtocolStore,
  page = 1,
): Promise<RasterizePdfResult> {
  const hashInfo = store.computeImageHashFast(pdfAbsPath);
  if (!hashInfo) {
    return { ok: false, error: `PDF figure not found: ${pdfAbsPath}` };
  }

  const targetPage = Math.max(1, Math.floor(page));
  const dpi = 180;
  const cacheDir = path.join(store.localDir, 'pdf-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const env = buildAugmentedEnv();

  const candidates: Array<{
    name: string;
    run: (targetPng: string) => Promise<string | null>;
  }> = [
    {
      name: 'pdftoppm',
      run: async (targetPng) => {
        const outPrefix = targetPng.replace(/\.png$/, '_tmp');
        await execFileAsync(
          'pdftoppm',
          ['-png', '-r', String(dpi), '-singlefile', '-f', String(targetPage), '-l', String(targetPage), pdfAbsPath, outPrefix],
          { timeout: 15_000, env },
        );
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
      run: async (targetPng) => {
        await execFileAsync(
          'mutool',
          ['draw', '-F', 'png', '-r', String(dpi), '-o', targetPng, pdfAbsPath, String(targetPage)],
          { timeout: 15_000, env },
        );
        return fs.existsSync(targetPng) ? targetPng : null;
      },
    },
  ];

  if (process.platform === 'darwin' && targetPage === 1) {
    candidates.push({
      name: 'sips',
      run: async (targetPng) => {
        await execFileAsync('sips', ['-s', 'format', 'png', pdfAbsPath, '--out', targetPng], { timeout: 15_000, env });
        return fs.existsSync(targetPng) ? targetPng : null;
      },
    });
  }

  // Fast cache check across supported tools
  for (const c of candidates) {
    const cachedPng = path.join(cacheDir, `${hashInfo.sha256.slice(0, 20)}_${c.name}_p${targetPage}_r${dpi}.png`);
    if (fs.existsSync(cachedPng) && fs.statSync(cachedPng).size > 64) {
      return { ok: true, pngAbsPath: cachedPng, toolUsed: `${c.name} (cache)` };
    }
  }

  for (const c of candidates) {
    const targetPng = path.join(cacheDir, `${hashInfo.sha256.slice(0, 20)}_${c.name}_p${targetPage}_r${dpi}.png`);
    try {
      const out = await c.run(targetPng);
      if (out && fs.existsSync(out)) {
        return { ok: true, pngAbsPath: out, toolUsed: c.name };
      }
    } catch {
      // try next tool
    }
  }

  const installHint =
    process.platform === 'win32'
      ? 'Install Poppler (`winget install oschwartz10612.Poppler`) or TeX Live / MiKTeX (`pdftoppm`), or place a same-named `.png` beside the `.pdf`.'
      : process.platform === 'darwin'
        ? 'Install Poppler (`brew install poppler`) or use built-in `sips`.'
        : 'Install Poppler (`sudo apt install poppler-utils`) or MuPDF (`mupdf-tools`).';

  return {
    ok: false,
    error: `Vector PDF figure requires a local rasterizer (pdftoppm / mutool) to keep Sideink lightweight. ${installHint}`,
  };
}
