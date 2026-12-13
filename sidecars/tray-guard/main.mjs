import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DraftStore } from '../../lib/draft-store.mjs';
import { AntigravityCdpClient } from '../../lib/cdp-client.mjs';
import { TrayBridge } from '../../lib/tray-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.resolve(__dirname, '../../ui/index.html');
const FAST_RETRY_MS = 800;
const HEALTH_CHECK_MS = 4000;
const RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export function startGuardService() {
  const store = new DraftStore();
  const cdp = new AntigravityCdpClient();
  const tray = new TrayBridge();

  let lastObservedText = '';
  let lastConversationId = '';
  let quitting = false;
  let connectInFlight = null;
  let healthTimer = null;
  const autoRestoredConversations = new Set();
  const sseClients = new Set();

  function buildFullState() {
    return {
      ...store.snapshot(),
      runtime: {
        cdpConnected: cdp.connected,
        attachedPages: cdp.sessions.size,
        trayReady: tray.ready,
        trayHidden: tray.hidden,
        platform: process.platform
      }
    };
  }

  function broadcastState() {
    if (!sseClients.size) return;
    const line = `data: ${JSON.stringify(buildFullState())}\n\n`;
    for (const res of sseClients) {
      try { res.write(line); } catch { sseClients.delete(res); }
    }
  }

  function syncTrayState() {
    const s = store.getSettings();
    const count = store.listDrafts().length;
    tray.syncState({
      autoRestore: s.autoRestore,
      closeGuard: s.closeGuard,
      cdpConnected: cdp.connected,
      draftCount: count
    });
    tray.updateTooltip(
      count > 0
        ? `Antigravity Draft & Tray (${count} unsent)`
        : 'Antigravity Draft & Tray Guard'
    );
    broadcastState();
  }

  async function ensureConnected() {
    if (quitting) return false;
    if (connectInFlight) return connectInFlight;

    connectInFlight = (async () => {
      try {
        const closeGuard = store.getSettings().closeGuard;
        if (!cdp.connected) {
          await cdp.connect({ closeGuard });
          syncTrayState();
        } else {
          await cdp.verifyAndHealAll();
        }
        return true;
      } catch {
        return false;
      } finally {
        connectInFlight = null;
      }
    })();

    return connectInFlight;
  }

  function scheduleNextCheck(ok) {
    if (quitting) return;
    clearTimeout(healthTimer);
    healthTimer = setTimeout(async () => {
      const healthy = await ensureConnected();
      scheduleNextCheck(healthy);
    }, ok ? HEALTH_CHECK_MS : FAST_RETRY_MS);
  }

  async function handleComposerEvent(composer) {
    if (quitting) return;

    if (composer.type === 'minimize_to_tray') {
      // Never hide window if tray is unavailable (prevents unrecoverable hidden window)
      if (tray.ready) {
        tray.hide();
      }
      // Best-effort draft save; must never block window hiding
      try {
        if (composer.found && composer.text && composer.text.trim()) {
          store.upsertDraft({
            conversationId: composer.conversationId || 'global',
            project: composer.project,
            title: composer.title,
            text: composer.text
          });
        }
      } catch {}
      syncTrayState();
      return;
    }

    if (!composer.found) return;
    const convId = composer.conversationId || 'global';
    const text = composer.text || '';

    // Auto-restore once per session when opening an empty composer with a recent unsent draft
    if (
      !text.trim() &&
      store.getSettings().autoRestore &&
      !autoRestoredConversations.has(convId) &&
      lastConversationId !== convId
    ) {
      const candidate = store.getDraft(convId) || (convId === 'global' ? store.getLatestDraft() : null);
      autoRestoredConversations.add(convId);
      if (candidate && candidate.text && Date.now() - new Date(candidate.updatedAt).getTime() < RESTORE_MAX_AGE_MS) {
        try {
          const restored = await cdp.restoreComposerText(candidate.text);
          if (restored) {
            lastObservedText = candidate.text;
            lastConversationId = convId;
            syncTrayState();
            return;
          }
        } catch {}
      }
    }

    if (text !== lastObservedText || convId !== lastConversationId) {
      try {
        if (text.trim()) {
          store.upsertDraft({
            conversationId: convId,
            project: composer.project,
            title: composer.title,
            text
          });
        } else if (lastObservedText.trim() && lastConversationId === convId) {
          store.markCleared(convId);
        }
      } catch {}
      lastObservedText = text;
      lastConversationId = convId;
      syncTrayState();
    }
  }

  cdp.on('composer_event', (evt) => {
    void handleComposerEvent(evt);
  });

  cdp.on('connected', () => {
    syncTrayState();
  });

  cdp.on('disconnected', () => {
    syncTrayState();
    scheduleNextCheck(false);
  });

  tray.on('tray_ready', () => {
    syncTrayState();
  });

  tray.on('hidden', () => broadcastState());
  tray.on('shown', () => broadcastState());

  tray.on('toggle_setting', async ({ key, value }) => {
    if (key !== 'autoRestore' && key !== 'closeGuard') return;
    const saved = store.updateSettings({ [key]: Boolean(value) });
    if (key === 'closeGuard' && cdp.connected) {
      try { await cdp.setCloseGuard(saved.closeGuard); } catch {}
    }
    syncTrayState();
  });

  tray.on('quit_requested', async () => {
    quitting = true;
    clearTimeout(healthTimer);
    try {
      if (cdp.connected) await cdp.setCloseGuard(false);
    } catch {}
    tray.forceClose();
  });

  tray.start();
  void ensureConnected().then((ok) => scheduleNextCheck(ok));

  const port = Number(process.env.SIDECAR_WEB_PORT || process.env.PORT || 0);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/') {
      try {
        const html = readFileSync(UI_HTML_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err.message);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(`data: ${JSON.stringify(buildFullState())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      sendJson(res, 200, buildFullState());
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const body = await readJsonBody(req);
        const patch = {};
        if (typeof body.autoRestore === 'boolean') patch.autoRestore = body.autoRestore;
        if (typeof body.closeGuard === 'boolean') patch.closeGuard = body.closeGuard;
        const saved = store.updateSettings(patch);
        if (typeof patch.closeGuard === 'boolean' && cdp.connected) {
          await cdp.setCloseGuard(saved.closeGuard);
        }
        syncTrayState();
        sendJson(res, 200, { ok: true, settings: saved });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/restore') {
      try {
        const body = await readJsonBody(req);
        const text = String(body.text || '');
        if (!text) return sendJson(res, 400, { ok: false, error: 'Empty text' });
        await ensureConnected();
        const ok = await cdp.restoreComposerText(text);
        sendJson(res, 200, { ok });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/delete') {
      try {
        const body = await readJsonBody(req);
        const deleted = store.deleteDraft(String(body.conversationId || ''));
        syncTrayState();
        sendJson(res, 200, { ok: deleted });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/tray/hide') {
      sendJson(res, 200, { ok: tray.hide() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/tray/show') {
      sendJson(res, 200, { ok: tray.show() });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1');

  const shutdown = async () => {
    quitting = true;
    clearTimeout(healthTimer);
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    tray.stop();
    await cdp.close();
    server.close();
  };

  process.on('SIGINT', () => void shutdown().then(() => process.exit(0)));
  process.on('SIGTERM', () => void shutdown().then(() => process.exit(0)));

  return { server, store, cdp, tray, shutdown };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  startGuardService();
}
