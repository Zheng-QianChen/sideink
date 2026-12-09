import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';

export interface BridgeOpenPayload {
  filePath: string | null;
  workspaceRoot: string;
  viewMode: 'all' | 'final' | 'original';
}

export interface BridgeToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

export type BridgeToolDispatcher = (
  name: string,
  args: Record<string, unknown>,
) => Promise<BridgeToolResult>;

const MAX_BODY_BYTES = 25 * 1024 * 1024; // Allow saving large Markdown papers cleanly

export class LocalBrowserBridge {
  private server: http.Server | null = null;
  private port = 0;
  private readonly token = crypto.randomBytes(24).toString('hex');
  private readonly sseClients = new Set<http.ServerResponse>();
  private latestOpen: BridgeOpenPayload | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly readHtml: () => string,
    private readonly dispatchTool: BridgeToolDispatcher,
  ) {}

  get isRunning(): boolean {
    return this.server !== null && this.port > 0;
  }

  get activeTabCount(): number {
    return this.sseClients.size;
  }

  getUrl(): string {
    return `http://127.0.0.1:${this.port}/?token=${this.token}`;
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const normalized = hostHeader.trim().toLowerCase();
    return normalized === `127.0.0.1:${this.port}` || normalized === `localhost:${this.port}`;
  }

  private isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) return true; // Same-origin GET / non-CORS navigation
    const normalized = originHeader.trim().toLowerCase();
    return (
      normalized === `http://127.0.0.1:${this.port}` ||
      normalized === `http://localhost:${this.port}`
    );
  }

  private verifyToken(candidate: string | null | undefined): boolean {
    if (!candidate || candidate.length !== this.token.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(this.token));
    } catch {
      return false;
    }
  }

  async ensureStarted(): Promise<{ port: number; url: string }> {
    if (this.server && this.port > 0) {
      return { port: this.port, url: this.getUrl() };
    }

    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          }
          res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: String(err) }] }));
        });
      });

      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind local MarkReview loopback server'));
          return;
        }
        this.server = srv;
        this.port = addr.port;
        this.heartbeatTimer = setInterval(() => {
          for (const client of this.sseClients) {
            try {
              client.write(': ping\n\n');
            } catch {
              this.sseClients.delete(client);
            }
          }
        }, 25000);
        this.heartbeatTimer.unref?.();
        resolve();
      });
    });

    return { port: this.port, url: this.getUrl() };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Defense against DNS rebinding & cross-origin requests
    if (!this.isAllowedHost(req.headers.host) || !this.isAllowedOrigin(req.headers.origin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: invalid Host or Origin');
      return;
    }

    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    const pathname = parsedUrl.pathname;

    // 1. Main UI HTML page
    if (req.method === 'GET' && pathname === '/') {
      const qTok = parsedUrl.searchParams.get('token');
      if (!this.verifyToken(qTok)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Unauthorized: missing or invalid MarkReview session token');
        return;
      }

      const bridgeConfig = JSON.stringify({
        token: this.token,
        initialOpen: this.latestOpen,
      }).replace(/</g, '\\u003c');

      const injectTag = `<script>window.__MD_REVIEW_BRIDGE__=${bridgeConfig};</script>`;
      const rawHtml = this.readHtml();
      const html = rawHtml.includes('</head>')
        ? rawHtml.replace('</head>', () => `${injectTag}\n</head>`)
        : `${injectTag}\n${rawHtml}`;

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; connect-src 'self';",
      });
      res.end(html);
      return;
    }

    // 2. SSE channel for live open_md_review tab updates (no duplicate browser tabs!)
    if (req.method === 'GET' && pathname === '/api/events') {
      const qTok = parsedUrl.searchParams.get('token');
      if (!this.verifyToken(qTok)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Unauthorized');
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      this.sseClients.add(res);
      req.on('close', () => {
        this.sseClients.delete(res);
      });
      return;
    }

    // 3. Tool RPC endpoint mirroring ext-apps `callServerTool`
    if (req.method === 'POST' && pathname === '/api/tool') {
      const hdrTok = typeof req.headers['x-md-review-token'] === 'string'
        ? req.headers['x-md-review-token']
        : null;
      if (!this.verifyToken(hdrTok)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Unauthorized token' }] }));
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_BODY_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Payload too large' }] }));
          return;
        }
        chunks.push(buf);
      }

      let body: { name?: string; arguments?: Record<string, unknown> };
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Invalid JSON body' }] }));
        return;
      }

      if (!body.name || typeof body.name !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Missing tool name' }] }));
        return;
      }

      const result = await this.dispatchTool(body.name, body.arguments || {});
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }

  async openOrNotify(
    payload: BridgeOpenPayload,
    options?: { autoOpenBrowser?: boolean },
  ): Promise<{ url: string; openedBrowser: boolean; reusedExistingTab: boolean }> {
    const { url } = await this.ensureStarted();
    this.latestOpen = payload;

    if (this.sseClients.size > 0) {
      const msg = `event: open\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const client of this.sseClients) {
        try {
          client.write(msg);
        } catch {
          this.sseClients.delete(client);
        }
      }
      if (this.sseClients.size > 0) {
        return { url, openedBrowser: false, reusedExistingTab: true };
      }
    }

    const openedBrowser = options?.autoOpenBrowser !== false ? openUrlInPreferredBrowser(url) : false;
    return { url, openedBrowser, reusedExistingTab: false };
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const c of this.sseClients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }
}

export function openUrlInPreferredBrowser(url: string): boolean {
  try {
    if (process.platform === 'win32') {
      const edgeCandidates = [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ];
      const edgeExe = edgeCandidates.find((p) => fs.existsSync(p));
      if (edgeExe) {
        const child = spawn(edgeExe, [url], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        return true;
      }
      const fallback = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      fallback.unref();
      return true;
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    }
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
