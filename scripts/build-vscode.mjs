import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const vsDir = path.join(root, 'packages', 'vscode');
const distDir = path.join(vsDir, 'dist');
const assetsDir = path.join(vsDir, 'assets');
fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(assetsDir, { recursive: true });

// 1. Bundle extension.ts -> dist/extension.js (CommonJS for VS Code Extension Host, 0 CM6!)
const outJs = path.join(distDir, 'extension.js');
await esbuild.build({
  entryPoints: [path.join(vsDir, 'src', 'extension.ts')],
  outfile: outJs,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  minify: true,
  sourcemap: false,
  external: ['vscode', 'node:*'],
});

// 2. Generate crisp 128x128 MarkReview icon.png (zero external image deps!)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}
function buildExtensionIconPng() {
  const w = 128;
  const h = 128;
  const rgba = Buffer.alloc(w * h * 4, 0);
  const setPx = (x, y, r, g, b, a = 255) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const i = (y * w + x) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Rounded academic ivory card with cobalt/crimson MarkReview accent
      const dx = Math.max(24 - x, x - 103, 0);
      const dy = Math.max(24 - y, y - 103, 0);
      if (dx * dx + dy * dy <= 20 * 20) {
        setPx(x, y, 250, 249, 245, 255);
      }
    }
  }
  const fill = (x, y, rw, rh, r, g, b) => {
    for (let py = y; py < y + rh; py++) for (let px = x; px < x + rw; px++) setPx(px, py, r, g, b, 255);
  };
  // Manuscript lines + blue insertion underline + red track-change bar + teal AI comment dot
  fill(26, 30, 52, 8, 30, 41, 59);
  fill(26, 48, 76, 6, 100, 116, 139);
  fill(26, 62, 46, 6, 220, 38, 38); // crimson deletion line
  fill(26, 76, 64, 6, 37, 99, 235); // cobalt insertion line
  fill(26, 90, 48, 6, 148, 163, 184);
  // Teal AI Commenter badge circle at bottom-right
  for (let y = 76; y <= 112; y++) {
    for (let x = 76; x <= 112; x++) {
      const d = (x - 94) ** 2 + (y - 94) ** 2;
      if (d <= 17 * 17) setPx(x, y, 8, 145, 178, 255);
      if (d <= 6 * 6) setPx(x, y, 255, 255, 255, 255);
    }
  }
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
fs.writeFileSync(path.join(assetsDir, 'icon.png'), buildExtensionIconPng());

// 3. Copy README & LICENSE for standalone VSIX packaging
const vsReadme = path.join(vsDir, 'README.md');
if (!fs.existsSync(vsReadme)) {
  fs.writeFileSync(
    vsReadme,
    `# MarkReview for VS Code (Markdown + LaTeX)\n\nUltra-light native Word-style Track Changes, zero-pollution margin comments (\`.markreview/\` Protocol v2), visual figure box annotation (PNG/JPG/SVG + lazy PDF vector figures), and AI co-editing for \`.md\` and \`.tex\` manuscripts.\n\n- Zero CodeMirror 6 duplication, zero resident daemons, zero SQLite.\n- Compatible with Visual Studio Code, Cursor, Windsurf, Antigravity, and VSCodium (Open VSX).\n`,
    'utf8',
  );
}
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(vsDir, 'LICENSE'));

// 4. Package deterministic standard `.vsix` (ZIP with [Content_Types].xml + extension.vsixmanifest + extension/*)
// Zero external vsce dependency required to verify exact packaged VSIX byte size!
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

const pkg = JSON.parse(fs.readFileSync(path.join(vsDir, 'package.json'), 'utf8'));
const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".png" ContentType="image/png"/>
  <Default Extension=".svg" ContentType="image/svg+xml"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>`;

const manifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}"/>
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Categories>${pkg.categories.join(',')}</Categories>
    <Tags>${pkg.keywords.join(',')}</Tags>
    <License>extension/LICENSE</License>
    <Icon>extension/assets/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/assets/icon.png" Addressable="true"/>
  </Assets>
</PackageManifest>`;

const vsixFiles = [
  { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
  { name: 'extension.vsixmanifest', data: Buffer.from(manifestXml, 'utf8') },
  { name: 'extension/package.json', data: fs.readFileSync(path.join(vsDir, 'package.json')) },
  { name: 'extension/README.md', data: fs.readFileSync(vsReadme) },
  { name: 'extension/LICENSE', data: fs.readFileSync(path.join(vsDir, 'LICENSE')) },
  { name: 'extension/dist/extension.js', data: fs.readFileSync(outJs) },
  { name: 'extension/assets/icon.png', data: fs.readFileSync(path.join(assetsDir, 'icon.png')) },
  { name: 'extension/assets/sidebar-icon.svg', data: fs.readFileSync(path.join(assetsDir, 'sidebar-icon.svg')) },
];

const vsixPath = path.join(distDir, `${pkg.name}-${pkg.version}.vsix`);
const vsixBuf = buildZip(vsixFiles);
fs.writeFileSync(vsixPath, vsixBuf);

const jsKiB = (fs.statSync(outJs).size / 1024).toFixed(1);
const vsixKiB = (vsixBuf.length / 1024).toFixed(1);
console.log(`[build-vscode] Built dist/extension.js (${jsKiB} KiB) & ${path.basename(vsixPath)} (${vsixKiB} KiB)`);

if (vsixBuf.length > 2 * 1024 * 1024) {
  throw new Error(`VSIX exceeded 2 MiB budget (${vsixKiB} KiB)!`);
}
if (fs.readFileSync(outJs, 'utf8').includes('@codemirror/view')) {
  throw new Error('Zero-CM6 invariant violated in vscode-markreview bundle!');
}
