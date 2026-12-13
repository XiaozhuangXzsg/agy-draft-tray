import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const GUARD_SCRIPT_VERSION = 2;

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
 * Determine whether a CDP target is an Antigravity main app page (supports HTTP and HTTPS on dynamic local ports).
 */
export function isAntigravityPageTarget(target) {
  if (!target || target.type !== 'page' || !target.url) return false;
  try {
    const u = new URL(target.url);
    const isLocalHost = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    const isHttp = u.protocol === 'http:' || u.protocol === 'https:';
    if (!isLocalHost || !isHttp || !u.port) return false;
    // Exclude sidecar webviews or non-app local pages when recognizable
    if (/^\/(api|sidecar)\b/i.test(u.pathname)) return false;
    return true;
  } catch {
    return false;
  }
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

function buildCloseGuardScript(enabled) {
  return `(() => {
    const TARGET_VER = ${GUARD_SCRIPT_VERSION};
    if (window.__agyDraftTrayGuardCleanup && window.__agyDraftTrayGuardVersion !== TARGET_VER) {
      try { window.__agyDraftTrayGuardCleanup(); } catch {}
    }

    if (window.__agyDraftTrayGuardVersion !== TARGET_VER) {
      window.__agyDraftTrayGuardVersion = TARGET_VER;
      window.__agyDraftTrayGuardInstalled = true;
      window.__agyDraftTrayGuardEnabled = false;
      window.__agyLastTrayTriggerAt = 0;

      const isTitlebarCloseButton = (event) => {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
        for (const node of path) {
          if (!node || node.nodeType !== 1) continue;
          const el = node;
          const aria = String(el.getAttribute?.('aria-label') || '').trim().toLowerCase();
          const title = String(el.getAttribute?.('title') || '').trim().toLowerCase();
          const tag = String(el.tagName || '').toUpperCase();
          const role = String(el.getAttribute?.('role') || '').toLowerCase();
          const isCloseLabel = aria === 'close' || title === 'close' || aria === '关闭' || title === '关闭' || el.classList?.contains('close');
          const isInteractive = tag === 'BUTTON' || tag === 'A' || role === 'button';
          if (isCloseLabel && isInteractive) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.top <= 20 && r.height <= 56 && r.right >= (window.innerWidth - 90)) {
              return true;
            }
          }
        }
        return false;
      };

      const notifyMinimize = () => {
        const now = Date.now();
        if (now - window.__agyLastTrayTriggerAt <= 250) return;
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
      };

      const interceptClose = (e) => {
        if (!window.__agyDraftTrayGuardEnabled) return;
        if (!isTitlebarCloseButton(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (e.type === 'pointerdown' || e.type === 'mousedown' || e.type === 'click') {
          notifyMinimize();
        }
      };

      const interceptKeydown = (e) => {
        if (!window.__agyDraftTrayGuardEnabled) return;
        if (e.altKey && (e.key === 'F4' || e.code === 'F4')) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          notifyMinimize();
        }
      };

      const onBeforeUnload = (e) => {
        if (window.__agyDraftTrayGuardEnabled) {
          e.preventDefault();
          e.returnValue = '';
        }
      };

      const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
      for (const ev of events) window.addEventListener(ev, interceptClose, true);
      window.addEventListener('keydown', interceptKeydown, true);
      window.addEventListener('beforeunload', onBeforeUnload);

      window.__agyDraftTrayGuardCleanup = () => {
        for (const ev of events) window.removeEventListener(ev, interceptClose, true);
        window.removeEventListener('keydown', interceptKeydown, true);
        window.removeEventListener('beforeunload', onBeforeUnload);
      };
    }

    window.__agyDraftTrayGuardEnabled = ${Boolean(enabled)};
    return {
      version: window.__agyDraftTrayGuardVersion,
      enabled: window.__agyDraftTrayGuardEnabled
    };
  })()`;
}

function buildComposerWatcherScript() {
  return `(() => {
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

    const mo = new MutationObserver(() => {
      if (!window.__agyLastUrl || window.__agyLastUrl !== location.href) {
        window.__agyLastUrl = location.href;
        schedulePush(40, 'nav');
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    pushNow('init');
    return true;
  })()`;
}

/**
 * Multi-window, event-driven CDP client using Node 24 native WebSocket + Runtime.addBinding.
 */
export class AntigravityCdpClient extends EventEmitter {
  constructor({ appDataDir = process.env.APPDATA, logger = console } = {}) {
    super();
    this.appDataDir = appDataDir;
    this.logger = logger;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.sessions = new Map(); // targetId -> sessionId
    this.primaryTargetId = null;
    this.epoch = 0;
    this.closeGuardEnabled = true;
    this.wsOpen = false;
  }

  get connected() {
    return this.wsOpen && this.sessions.size > 0;
  }

  get sessionId() {
    if (this.primaryTargetId && this.sessions.has(this.primaryTargetId)) {
      return this.sessions.get(this.primaryTargetId);
    }
    const first = this.sessions.values().next();
    return first.done ? null : first.value;
  }

  async connect({ closeGuard = this.closeGuardEnabled } = {}) {
    this.closeGuardEnabled = Boolean(closeGuard);
    const wsUrl = resolveDevToolsEndpoint(this.appDataDir);
    if (!wsUrl) throw new Error('DevToolsActivePort not found');

    const myEpoch = ++this.epoch;
    await this.#closeInternal();

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP connection timeout'));
      }, 4000);

      ws.onopen = () => {
        clearTimeout(timer);
        if (myEpoch !== this.epoch) {
          try { ws.close(); } catch {}
          return reject(new Error('Superseded CDP connection'));
        }
        this.ws = ws;
        this.wsOpen = true;
        resolve();
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || 'CDP WebSocket error'));
      };
      ws.onclose = () => {
        if (myEpoch !== this.epoch) return;
        const wasConnected = this.connected;
        this.ws = null;
        this.wsOpen = false;
        this.sessions.clear();
        this.primaryTargetId = null;
        for (const [, p] of this.pending) {
          p.reject(new Error('CDP connection closed'));
        }
        this.pending.clear();
        if (wasConnected) this.emit('disconnected');
      };
      ws.onmessage = (event) => {
        if (myEpoch !== this.epoch) return;
        this.#onMessage(event.data);
      };
    });

    await this.send('Target.setDiscoverTargets', { discover: true });
    const count = await this.attachAllPages();
    if (count === 0) {
      await this.close();
      throw new Error('Antigravity main page target not found');
    }
    this.emit('connected');
  }

  async #closeInternal() {
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.wsOpen = false;
    this.sessions.clear();
    this.primaryTargetId = null;
  }

  async close() {
    this.epoch++;
    await this.#closeInternal();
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

    if (msg.method === 'Target.targetCreated' || msg.method === 'Target.targetInfoChanged') {
      const info = msg.params?.targetInfo;
      if (isAntigravityPageTarget(info) && !this.sessions.has(info.targetId)) {
        void this.attachTarget(info.targetId).catch(() => {});
      }
      return;
    }

    if (msg.method === 'Target.targetDestroyed') {
      const tid = msg.params?.targetId;
      if (tid && this.sessions.has(tid)) {
        this.sessions.delete(tid);
        if (this.primaryTargetId === tid) {
          const next = this.sessions.keys().next();
          this.primaryTargetId = next.done ? null : next.value;
        }
        if (this.sessions.size === 0) this.emit('disconnected');
      }
      return;
    }

    if (msg.method === 'Target.detachedFromTarget') {
      const sid = msg.params?.sessionId;
      for (const [tid, s] of this.sessions.entries()) {
        if (s === sid) {
          this.sessions.delete(tid);
          if (this.primaryTargetId === tid) this.primaryTargetId = null;
        }
      }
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

  async attachTarget(targetId) {
    if (this.sessions.has(targetId)) return this.sessions.get(targetId);
    const attached = await this.send('Target.attachToTarget', {
      targetId,
      flatten: true
    });
    const sid = attached.sessionId;
    this.sessions.set(targetId, sid);
    if (!this.primaryTargetId) this.primaryTargetId = targetId;

    await this.send('Page.enable', {}, sid).catch(() => {});
    await this.send('Runtime.enable', {}, sid);
    await this.send('Runtime.addBinding', { name: '__agyDraftNotify' }, sid);

    // Pre-register guard for future reloads/navigations
    const guardSource = buildCloseGuardScript(this.closeGuardEnabled);
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: guardSource }, sid).catch(() => {});

    // Install close guard FIRST (highest priority), then composer watcher
    await this.evaluateOnSession(sid, guardSource);
    await this.evaluateOnSession(sid, buildComposerWatcherScript());
    return sid;
  }

  async attachAllPages() {
    const res = await this.send('Target.getTargets');
    const pages = (res?.targetInfos || []).filter(isAntigravityPageTarget);
    let attachedCount = 0;
    for (const p of pages) {
      try {
        await this.attachTarget(p.targetId);
        attachedCount++;
      } catch {}
    }
    return attachedCount;
  }

  async evaluateOnSession(sid, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: false },
      sid
    );
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'CDP evaluate exception');
    }
    return res?.result?.value;
  }

  async evaluate(expression) {
    const sid = this.sessionId;
    if (!sid) throw new Error('No attached Antigravity page session');
    return this.evaluateOnSession(sid, expression);
  }

  async verifyAndHealAll() {
    await this.attachAllPages();
    const guardSource = buildCloseGuardScript(this.closeGuardEnabled);
    const watcherSource = buildComposerWatcherScript();
    for (const sid of this.sessions.values()) {
      try {
        const status = await this.evaluateOnSession(
          sid,
          `({ guardVer: window.__agyDraftTrayGuardVersion || 0, guardEnabled: Boolean(window.__agyDraftTrayGuardEnabled), watcher: Boolean(window.__agyDraftWatcherInstalled), notify: typeof window.__agyDraftNotify === 'function' })`
        );
        if (!status?.notify) {
          await this.send('Runtime.addBinding', { name: '__agyDraftNotify' }, sid);
        }
        if (status?.guardVer !== GUARD_SCRIPT_VERSION || status?.guardEnabled !== this.closeGuardEnabled) {
          await this.evaluateOnSession(sid, guardSource);
        }
        if (!status?.watcher) {
          await this.evaluateOnSession(sid, watcherSource);
        }
      } catch {}
    }
  }

  async setCloseGuard(enabled) {
    this.closeGuardEnabled = Boolean(enabled);
    const guardSource = buildCloseGuardScript(this.closeGuardEnabled);
    let lastResult = { version: GUARD_SCRIPT_VERSION, enabled: this.closeGuardEnabled };
    for (const sid of this.sessions.values()) {
      try {
        lastResult = await this.evaluateOnSession(sid, guardSource);
      } catch {}
    }
    return lastResult;
  }

  async restoreComposerText(text) {
    if (!text) return false;
    const sid = this.sessionId;
    if (!sid) return false;
    const focused = await this.evaluateOnSession(sid, `(() => {
      const input = document.querySelector('[aria-label="Message input"][contenteditable="true"], [data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
      if (!input) return false;
      input.focus();
      return true;
    })()`);
    if (!focused) return false;

    await this.send('Input.insertText', { text }, sid);
    return true;
  }
}
