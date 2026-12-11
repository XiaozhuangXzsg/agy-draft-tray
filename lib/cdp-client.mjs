import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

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
 * Event-driven CDP client using Node 24 native WebSocket + Runtime.addBinding.
 */
export class AntigravityCdpClient extends EventEmitter {
  constructor({ appDataDir = process.env.APPDATA, logger = console } = {}) {
    super();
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
        const wasConnected = this.connected;
        this.connected = false;
        this.sessionId = null;
        this.targetId = null;
        for (const [, p] of this.pending) {
          p.reject(new Error('CDP connection closed'));
        }
        this.pending.clear();
        if (wasConnected) this.emit('disconnected');
      };
      ws.onmessage = (event) => {
        this.#onMessage(event.data);
      };
    });

    await this.attachMainPage();
    await this.installComposerWatcher();
    this.emit('connected');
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
      return;
    }

    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agyDraftNotify') {
      try {
        const payload = JSON.parse(msg.params.payload || '{}');
        const meta = parseAntigravityUrl(payload.url || '');
        this.emit('composer_event', {
          type: payload.type || 'draft',
          found: Boolean(payload.found),
          text: payload.text || '',
          conversationId: meta.conversationId,
          project: meta.project,
          title: String(payload.title || '').replace(/\s*-\s*Antigravity$/, '').trim()
        });
      } catch {}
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
    await this.send('Runtime.enable', {}, this.sessionId);
    await this.send('Runtime.addBinding', { name: '__agyDraftNotify' }, this.sessionId);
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
   * Install low-latency DOM event listeners inside Antigravity's main renderer.
   * Zero polling on idle; pushes changes within ~80ms (0ms on unload/hide).
   */
  async installComposerWatcher() {
    return this.evaluate(`(() => {
      const findInput = () => document.querySelector('[aria-label="Message input"][contenteditable="true"], [data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
      const readText = (el) => {
        if (!el) return '';
        const t = 'value' in el ? String(el.value || '') : String(el.innerText || '').replace(/\\n$/, '');
        return t === '\\n' ? '' : t;
      };
      const pushNow = (type = 'draft') => {
        if (typeof window.__agyDraftNotify !== 'function') return;
        const input = findInput();
        window.__agyDraftNotify(JSON.stringify({
          type,
          found: Boolean(input),
          text: readText(input),
          url: location.href,
          title: document.title
        }));
      };

      if (window.__agyDraftWatcherInstalled) {
        pushNow('sync');
        return true;
      }
      window.__agyDraftWatcherInstalled = true;

      let timer = null;
      const schedulePush = (delayMs = 80, type = 'draft') => {
        clearTimeout(timer);
        timer = setTimeout(() => pushNow(type), delayMs);
      };

      const onInput = (e) => {
        const input = findInput();
        if (input && (e.target === input || input.contains(e.target))) {
          schedulePush(80, 'draft');
        }
      };

      document.addEventListener('input', onInput, true);
      document.addEventListener('compositionend', onInput, true);
      document.addEventListener('paste', onInput, true);
      document.addEventListener('cut', onInput, true);
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) schedulePush(60, 'draft');
      }, true);

      window.addEventListener('beforeunload', () => pushNow('flush'));
      window.addEventListener('pagehide', () => pushNow('flush'));
      window.addEventListener('popstate', () => schedulePush(40, 'nav'));

      const origPush = history.pushState;
      history.pushState = function (...args) {
        const ret = origPush.apply(this, args);
        schedulePush(40, 'nav');
        return ret;
      };

      // Watch for SPA re-mounting the input box
      const mo = new MutationObserver(() => {
        if (!window.__agyLastUrl || window.__agyLastUrl !== location.href) {
          window.__agyLastUrl = location.href;
          schedulePush(40, 'nav');
        }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });

      pushNow('init');
      return true;
    })()`);
  }

  /**
   * On-demand read of active composer text, URL metadata, and window title.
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
   * Install or disable non-invasive close guard on the main window.
   * Intercepts the custom titlebar Close button (top-right) and routes it to tray hide,
   * while keeping modal/panel Close buttons untouched.
   */
  async setCloseGuard(enabled) {
    return this.evaluate(`(() => {
      if (!window.__agyDraftTrayGuardInstalled) {
        window.__agyDraftTrayGuardInstalled = true;
        window.__agyDraftTrayGuardEnabled = false;
        window.__agyLastTrayTriggerAt = 0;

        const isTitlebarCloseButton = (target) => {
          const btn = target && target.closest ? target.closest('button[aria-label="Close"], a.close[aria-label="Close"]') : null;
          if (!btn) return false;
          const r = btn.getBoundingClientRect();
          // Strictly match top-right window control button, never modal/tab close buttons
          return r.width > 0 && r.height > 0 && r.top <= 16 && r.height <= 48 && r.right >= (window.innerWidth - 80);
        };

        const interceptClose = (e) => {
          if (!window.__agyDraftTrayGuardEnabled) return;
          if (!isTitlebarCloseButton(e.target)) return;
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();

          if (e.type === 'click' || e.type === 'pointerdown') {
            const now = Date.now();
            if (now - window.__agyLastTrayTriggerAt > 250) {
              window.__agyLastTrayTriggerAt = now;
              if (typeof window.__agyDraftNotify === 'function') {
                const input = document.querySelector('[aria-label="Message input"][contenteditable="true"], [data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
                const text = input ? ('value' in input ? String(input.value || '') : String(input.innerText || '').replace(/\\n$/, '')) : '';
                window.__agyDraftNotify(JSON.stringify({
                  type: 'minimize_to_tray',
                  found: Boolean(input),
                  text: text === '\\n' ? '' : text,
                  url: location.href,
                  title: document.title
                }));
              }
            }
          }
        };

        document.addEventListener('pointerdown', interceptClose, true);
        document.addEventListener('mousedown', interceptClose, true);
        document.addEventListener('click', interceptClose, true);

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
