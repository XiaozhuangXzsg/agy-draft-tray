import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRAY_SCRIPT = path.resolve(__dirname, '../scripts/win-tray.ps1');

/**
 * Bridge between the Node.js Sidecar and the Windows NotifyIcon PowerShell helper,
 * with automatic crash recovery so the tray icon stays available.
 */
export class TrayBridge extends EventEmitter {
  constructor({ exePath = '', logger = console } = {}) {
    super();
    this.exePath = exePath;
    this.logger = logger;
    this.proc = null;
    this.ready = false;
    this.hidden = false;
    this.buffer = '';
    this.stopping = false;
    this.restartTimer = null;
    this.lastSyncPayload = null;
  }

  start() {
    if (process.platform !== 'win32' || this.proc) return;
    this.stopping = false;

    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-File',
      TRAY_SCRIPT
    ];
    if (this.exePath) {
      args.push('-ExePath', this.exePath);
    }

    const proc = spawn('powershell.exe', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.proc = proc;

    proc.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.event === 'tray_ready') {
            this.ready = true;
            if (this.lastSyncPayload) this.sendCommand(`sync:${this.lastSyncPayload}`);
          }
          if (msg.event === 'already_running') {
            this.stopping = true;
          }
          if (msg.event === 'hidden') this.hidden = true;
          if (msg.event === 'shown') this.hidden = false;
          this.emit(msg.event, msg);
        } catch {
          // Ignore non-JSON stdout noise
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.logger.error('[tray-bridge]', text);
    });

    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null;
      this.ready = false;
      this.emit('exit');
      if (!this.stopping) {
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          if (!this.stopping) this.start();
        }, 1500);
      }
    });
  }

  sendCommand(cmd) {
    if (!this.proc || !this.proc.stdin.writable) return false;
    this.proc.stdin.write(`${cmd}\n`);
    return true;
  }

  hide() { return this.ready && this.sendCommand('hide'); }
  show() { return this.sendCommand('show'); }
  toggle() { return this.sendCommand('toggle'); }
  forceClose() { return this.sendCommand('force_close'); }

  updateTooltip(text) {
    const clean = String(text || '').replace(/[\r\n]+/g, ' ').slice(0, 63);
    return this.sendCommand(`tooltip:${clean}`);
  }

  syncState({ autoRestore, closeGuard, cdpConnected, draftCount }) {
    const payload = JSON.stringify({
      autoRestore: Boolean(autoRestore),
      closeGuard: Boolean(closeGuard),
      cdpConnected: Boolean(cdpConnected),
      draftCount: Number(draftCount || 0)
    });
    this.lastSyncPayload = payload;
    return this.sendCommand(`sync:${payload}`);
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    if (!this.proc) return;
    this.sendCommand('exit');
    const proc = this.proc;
    setTimeout(() => {
      if (this.proc === proc) {
        try { proc.kill(); } catch {}
      }
    }, 800);
  }
}
