import fs from 'node:fs';
import path from 'node:path';

/**
 * Read Antigravity's DevToolsActivePort file to obtain the local Browser CDP WebSocket URL.
 */
export function resolveDevToolsEndpoint(appDataDir = process.env.APPDATA) {
  if (!appDataDir) return null;
  const portFile = path.join(appDataDir, 'Antigravity', 'DevToolsActivePort');
  if (!fs.existsSync(portFile)) return null;
  const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  if (lines.length < 2 || !lines[0] || !lines[1]) return null;
  return `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
}

/**
 * Parse conversationId and project slug from an Antigravity renderer URL.
 */
export function parseAntigravityUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const match = /\/c\/([a-f0-9-]+)/i.exec(u.pathname);
    return {
      conversationId: match ? match[1] : 'global',
      project: u.searchParams.get('project') || ''
    };
  } catch {
    return { conversationId: 'global', project: '' };
  }
}

/**
 * Lightweight CDP client using Node 24 native WebSocket (zero external dependencies).
 */
export class AntigravityCdpClient {
  constructor({ appDataDir = process.env.APPDATA, logger = console } = {}) {
    this.appDataDir = appDataDir;
    this.logger = logger;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.sessionId = null;
    this.targetId = null;
    this.connected = false;
  }

  async connect() {
    const wsUrl = resolveDevToolsEndpoint(this.appDataDir);
    if (!wsUrl) throw new Error('DevToolsActivePort not found');

    await this.close();

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('CDP connection timeout'));
      }, 4000);

      ws.onopen = () => {
        clearTimeout(timer);
        this.ws = ws;
        this.connected = true;
        resolve();
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || 'CDP WebSocket error'));
      };
      ws.onclose = () => {
        this.connected = false;
        this.sessionId = null;
        this.targetId = null;
        for (const [, p] of this.pending) {
          p.reject(new Error('CDP connection closed'));
        }
        this.pending.clear();
      };
      ws.onmessage = (event) => {
        this.#onMessage(event.data);
      };
    });

    await this.attachMainPage();
  }

  async close() {
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.sessionId = null;
    this.targetId = null;
  }

  #onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
      else resolve(msg.result);
    }
  }

  send(method, params = {}, sessionId = undefined) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket not open'));
    }
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 5000);
      this.pending.set(id, {
        resolve: (res) => { clearTimeout(timer); resolve(res); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async attachMainPage() {
    const res = await this.send('Target.getTargets');
    const pages = (res?.targetInfos || []).filter(
      (t) => t.type === 'page' && /^https:\/\/127\.0\.0\.1:\d+/.test(t.url || '')
    );
    if (!pages.length) throw new Error('Antigravity main page target not found');

    const page = pages[0];
    if (this.targetId === page.targetId && this.sessionId) return page;

    const attached = await this.send('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true
    });
    this.targetId = page.targetId;
    this.sessionId = attached.sessionId;
    return page;
  }

  async evaluate(expression) {
    if (!this.sessionId) await this.attachMainPage();
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: false },
      this.sessionId
    );
    return res?.result?.value;
  }

  /**
   * Read active composer text, URL metadata, and window title.
   */
  async readComposerState() {
    const data = await this.evaluate(`(() => {
      const input = document.querySelector('[aria-label="Message input"][contenteditable="true"], [data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
      if (!input) return { found: false, url: location.href, title: document.title };
      const text = 'value' in input ? String(input.value || '') : String(input.innerText || '').replace(/\\n$/, '');
      const normalized = text === '\\n' ? '' : text;
      return {
        found: true,
        text: normalized,
        url: location.href,
        title: document.title.replace(/\\s*-\\s*Antigravity$/, '').trim()
      };
    })()`);

    if (!data) return { found: false, text: '', conversationId: 'global', project: '', title: '' };
    const meta = parseAntigravityUrl(data.url);
    return {
      found: Boolean(data.found),
      text: data.text || '',
      conversationId: meta.conversationId,
      project: meta.project,
      title: data.title || ''
    };
  }

  /**
   * Focus the composer and insert text using CDP Input.insertText so Lexical/React state updates natively.
   */
  async restoreComposerText(text) {
    if (!text) return false;
    const focused = await this.evaluate(`(() => {
      const input = document.querySelector('[aria-label="Message input"][contenteditable="true"], [data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
      if (!input) return false;
      input.focus();
      return true;
    })()`);
    if (!focused) return false;

    await this.send('Input.insertText', { text }, this.sessionId);
    return true;
  }

  /**
   * Install or disable non-invasive beforeunload close guard on the main window.
   */
  async setCloseGuard(enabled) {
    return this.evaluate(`(() => {
      if (!window.__agyDraftTrayGuardInstalled) {
        window.__agyDraftTrayGuardInstalled = true;
        window.__agyDraftTrayGuardEnabled = false;
        window.addEventListener('beforeunload', (e) => {
          if (window.__agyDraftTrayGuardEnabled) {
            e.preventDefault();
            e.returnValue = '';
          }
        });
      }
      window.__agyDraftTrayGuardEnabled = ${Boolean(enabled)};
      return window.__agyDraftTrayGuardEnabled;
    })()`);
  }
}
