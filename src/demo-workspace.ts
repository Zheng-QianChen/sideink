import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { getSidecarPath, saveSidecar, type ReviewSidecarData } from './review-store.js';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

/**
 * Generates a crisp, self-contained 640x360 PNG benchmark bar chart using only node:zlib
 * so `npx markreview --demo` has zero binary assets or third-party dependencies.
 */
function buildDemoChartPng(): Buffer {
  const width = 640;
  const height = 360;
  const rgba = Buffer.alloc(width * height * 4, 255);

  const setPx = (x: number, y: number, r: number, g: number, b: number, a = 255) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = (y * width + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  const fillRect = (x: number, y: number, w: number, h: number, r: number, g: number, b: number) => {
    const x1 = Math.max(0, Math.round(x));
    const y1 = Math.max(0, Math.round(y));
    const x2 = Math.min(width, Math.round(x + w));
    const y2 = Math.min(height, Math.round(y + h));
    for (let py = y1; py < y2; py++) {
      for (let px = x1; px < x2; px++) {
        setPx(px, py, r, g, b);
      }
    }
  };

  const strokeRect = (x: number, y: number, w: number, h: number, t: number, r: number, g: number, b: number) => {
    fillRect(x, y, w, t, r, g, b);
    fillRect(x, y + h - t, w, t, r, g, b);
    fillRect(x, y, t, h, r, g, b);
    fillRect(x + w - t, y, t, h, r, g, b);
  };

  // Warm paper background & subtle frame
  fillRect(0, 0, width, height, 252, 252, 250);
  strokeRect(12, 12, width - 24, height - 24, 1, 226, 232, 240);

  // Horizontal grid lines
  const plotLeft = 72;
  const plotRight = 592;
  const plotTop = 44;
  const plotBottom = 304;
  for (let g = 0; g <= 4; g++) {
    const gy = plotTop + Math.round(((plotBottom - plotTop) * g) / 4);
    fillRect(plotLeft, gy, plotRight - plotLeft, 1, 232, 236, 242);
  }

  // Axes
  fillRect(plotLeft, plotTop, 2, plotBottom - plotTop, 51, 65, 85);
  fillRect(plotLeft, plotBottom, plotRight - plotLeft, 2, 51, 65, 85);

  // 4 grouped bar series (Baseline vs Ours)
  const groups = [
    { baseline: 0.34, ours: 0.62 },
    { baseline: 0.48, ours: 0.78 },
    { baseline: 0.56, ours: 0.87 },
    { baseline: 0.61, ours: 0.94 },
  ];
  const groupW = (plotRight - plotLeft - 48) / groups.length;
  for (let i = 0; i < groups.length; i++) {
    const gx = plotLeft + 28 + i * groupW;
    const bh1 = Math.round(groups[i].baseline * (plotBottom - plotTop - 24));
    const bh2 = Math.round(groups[i].ours * (plotBottom - plotTop - 24));
    // Baseline slate bar
    fillRect(gx, plotBottom - bh1, 34, bh1, 148, 163, 184);
    // Ours deep teal bar
    fillRect(gx + 40, plotBottom - bh2, 34, bh2, 8, 145, 178);
    // Error whisker cap
    fillRect(gx + 56, plotBottom - bh2 - 12, 2, 20, 15, 23, 42);
    fillRect(gx + 50, plotBottom - bh2 - 12, 14, 2, 15, 23, 42);
    fillRect(gx + 50, plotBottom - bh2 + 6, 14, 2, 15, 23, 42);
    // X-axis tick
    fillRect(gx + 36, plotBottom + 2, 2, 6, 71, 85, 105);
  }

  // Legend box intentionally overlapping the rightmost tallest bar (so the demo box annotation makes instant sense!)
  const legX = 392;
  const legY = 48;
  const legW = 186;
  const legH = 66;
  fillRect(legX, legY, legW, legH, 255, 255, 255);
  strokeRect(legX, legY, legW, legH, 2, 203, 213, 225);
  fillRect(legX + 16, legY + 18, 22, 11, 148, 163, 184);
  fillRect(legX + 46, legY + 21, 112, 5, 100, 116, 139);
  fillRect(legX + 16, legY + 40, 22, 11, 8, 145, 178);
  fillRect(legX + 46, legY + 43, 120, 5, 15, 23, 42);

  // Raw PNG scanlines with filter=0
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0;
    rgba.copy(raw, rowOff + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const DEMO_BASELINE_MD = `---
title: "Zero-Pollution Co-Editing for Plain-Text Academic Manuscripts"
author: "Demo Author"
date: "2026"
---

## Abstract

Modern scientific manuscripts are increasingly co-authored with AI coding agents in plain-text Markdown and LaTeX repositories [@vaswani2017attention]. However, standard Git diffs lack paragraph-level margin comments, live Track Changes, and visual figure feedback. We introduce a lightweight review sidecar that keeps source files clean while supporting fast human-in-the-loop revisions.

## 1. Method

Given a baseline draft $D_0$ and revised text $D_1$, we align token-level edits by minimizing the weighted edit objective:

$$\\mathcal{L}(D_0, D_1) = \\sum_{k=1}^{K} w_k \\cdot \\Delta_{\\text{tok}}(s_k, t_k) + \\lambda \\, \\Omega_{\\text{anchor}}$$

where $\\Omega_{\\text{anchor}}$ penalizes split tokens inside inline math or citation keys [@kaplan2020scaling]. All margin notes are stored strictly outside the manuscript.

## 2. Empirical Results

| Benchmark Setting | Baseline (ms) | MarkReview (ms) | Anchor Drift |
| --- | ---: | ---: | ---: |
| 10k-word Markdown | 142.0 | 18.4 | 0.0% |
| 50k-word Thesis | 685.0 | 64.2 | 0.0% |
| Multi-file LaTeX | 510.0 | 49.7 | 0.0% |

![Figure 1: Throughput scaling across manuscript sizes (Baseline slate vs. Ours teal).](figures/scaling-benchmark.png)

## 3. Conclusion

Sidecar-backed reviewing bridges Microsoft Word ergonomics with plain-text Git and AI workflows.
`;

const DEMO_CURRENT_MD = `---
title: "Zero-Pollution Co-Editing for Plain-Text Academic Manuscripts"
author: "Demo Author"
date: "2026"
---

## Abstract

Modern scientific manuscripts are increasingly co-authored with AI coding agents in plain-text Markdown and LaTeX repositories [@vaswani2017attention]. However, raw Git diffs lack paragraph-level margin comments, live Word-style Track Changes, and visual figure annotations. We introduce MarkReview, a zero-pollution review sidecar that keeps source files pristine while accelerating human-in-the-loop revisions.

## 1. Method

Given a baseline draft $D_0$ and revised text $D_1$, we align token-level edits by minimizing the weighted edit objective:

$$\\mathcal{L}(D_0, D_1) = \\sum_{k=1}^{K} w_k \\cdot \\Delta_{\\text{tok}}(s_k, t_k) + \\lambda \\, \\Omega_{\\text{anchor}}$$

where $\\Omega_{\\text{anchor}}$ penalizes split tokens inside inline math, CJK terms, or citation keys [@kaplan2020scaling]. All margin notes and revision baselines stay strictly outside the manuscript.

## 2. Empirical Results

| Benchmark Setting | Baseline (ms) | MarkReview (ms) | Anchor Drift |
| --- | ---: | ---: | ---: |
| 10k-word Markdown | 142.0 | 18.4 | 0.0% |
| 50k-word Thesis | 685.0 | 64.2 | 0.0% |
| Multi-file LaTeX | 510.0 | 49.7 | 0.0% |

![Figure 1: Throughput scaling across manuscript sizes (Baseline slate vs. Ours teal).](figures/scaling-benchmark.png)

## 3. Conclusion

Sidecar-backed reviewing bridges Microsoft Word ergonomics with plain-text Git and AI workflows without polluting your repository.
`;

const DEMO_BIB = `@inproceedings{vaswani2017attention,
  title={Attention Is All You Need},
  author={Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob},
  booktitle={Advances in Neural Information Processing Systems (NeurIPS)},
  year={2017}
}

@article{kaplan2020scaling,
  title={Scaling Laws for Neural Language Models},
  author={Kaplan, Jared and McCandlish, Sam and Henighan, Tom and Brown, Tom B.},
  journal={arXiv preprint arXiv:2001.08361},
  year={2020}
}
`;

export interface DemoWorkspaceInfo {
  workspaceRoot: string;
  filePath: string;
}

export function createDemoWorkspace(): DemoWorkspaceInfo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'markreview-demo-'));
  const figuresDir = path.join(root, 'figures');
  fs.mkdirSync(figuresDir, { recursive: true });

  const filePath = path.join(root, 'demo-paper.md');
  const figPath = path.join(figuresDir, 'scaling-benchmark.png');
  const bibPath = path.join(root, 'refs.bib');

  fs.writeFileSync(filePath, DEMO_CURRENT_MD, 'utf8');
  fs.writeFileSync(bibPath, DEMO_BIB, 'utf8');
  fs.writeFileSync(figPath, buildDemoChartPng());

  const figStat = fs.statSync(figPath);
  const nowIso = new Date().toISOString();
  const earlierIso = new Date(Date.now() - 12 * 60_000).toISOString();

  const sidecar: ReviewSidecarData = {
    version: 1,
    filePath,
    baseline: {
      content: DEMO_BASELINE_MD,
      updatedAt: earlierIso,
      label: 'Demo Baseline (Before AI Revision)',
    },
    history: [
      {
        id: 'hist-demo-0',
        content: DEMO_BASELINE_MD,
        createdAt: earlierIso,
        label: 'Initial Draft',
      },
    ],
    comments: [
      {
        id: 'cmt-demo-human',
        quote: 'minimizing the weighted edit objective',
        prefix: 'align token-level edits by ',
        suffix: ':\n\n$$\\mathcal{L}',
        headingContext: '1. Method',
        lineHint: 14,
        body: 'Clarify the default value of λ used in the 50k-word benchmark and note sensitivity.',
        author: 'Author',
        category: 'revision',
        status: 'open',
        createdAt: earlierIso,
        updatedAt: earlierIso,
        replies: [],
      },
      {
        id: 'cmt-demo-ai',
        quote: '50k-word Thesis | 685.0 | 64.2 | 0.0%',
        prefix: '| ',
        suffix: ' |',
        headingContext: '2. Empirical Results',
        lineHint: 25,
        body: 'Consider specifying the CPU model and number of warm runs in the table caption so latency numbers are reproducible.',
        author: 'AI Commenter',
        category: 'polish',
        status: 'open',
        createdAt: nowIso,
        updatedAt: nowIso,
        replies: [],
      },
      {
        id: 'cmt-demo-figure',
        quote: 'Figure 1: Throughput scaling across manuscript sizes',
        prefix: '![',
        suffix: '](figures/scaling-benchmark.png)',
        headingContext: '2. Empirical Results',
        lineHint: 28,
        body: 'The legend box overlaps the rightmost error bar — move the legend to the upper-left empty region.',
        author: 'Author',
        category: 'revision',
        status: 'open',
        createdAt: nowIso,
        updatedAt: nowIso,
        replies: [],
        imageAnchor: {
          src: 'figures/scaling-benchmark.png',
          kind: 'rect',
          x: 0.6,
          y: 0.12,
          w: 0.31,
          h: 0.21,
          naturalWidth: 640,
          naturalHeight: 360,
          imageMtimeMs: figStat.mtimeMs,
        },
      },
    ],
  };

  // Ensure sidecar dir exists and persist cleanly
  fs.mkdirSync(path.dirname(getSidecarPath(filePath)), { recursive: true });
  saveSidecar(filePath, sidecar);

  return { workspaceRoot: root, filePath };
}
