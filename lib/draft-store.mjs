import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const MAX_HISTORY = 25;

/**
 * Resolve default persistence path inside Antigravity plugin_data.
 */
export function getDefaultDataDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-draft-tray');
}

/**
 * Atomic JSON write via temp file + rename to survive crashes mid-write.
 */
function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Persistent store for unsent prompt drafts, sent history, and guard settings.
 */
export class DraftStore {
  constructor(dataDir = getDefaultDataDir()) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'state.json');
    this.state = this.#load();
  }

  #defaultState() {
    return {
      version: 1,
      settings: {
        autoRestore: true,
        closeGuard: true,
        minimizeToTrayOnClose: true
      },
      // Active unsent drafts keyed by conversationId (or "global")
      drafts: {},
      // Recent snapshots kept even after clear/send for accidental loss recovery
      history: []
    };
  }

  #load() {
    try {
      if (!fs.existsSync(this.filePath)) return this.#defaultState();
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const def = this.#defaultState();
      return {
        version: 1,
        settings: { ...def.settings, ...(raw.settings || {}) },
        drafts: raw.drafts && typeof raw.drafts === 'object' ? raw.drafts : {},
        history: Array.isArray(raw.history) ? raw.history.slice(0, MAX_HISTORY) : []
      };
    } catch {
      return this.#defaultState();
    }
  }

  #save() {
    atomicWriteJson(this.filePath, this.state);
  }

  getSettings() {
    return { ...this.state.settings };
  }

  updateSettings(patch) {
    this.state.settings = { ...this.state.settings, ...patch };
    this.#save();
    return this.getSettings();
  }

  /**
   * Save or update an active draft for a conversation.
   */
  upsertDraft({ conversationId = 'global', project = '', title = '', text = '' }) {
    const cleanText = String(text ?? '');
    const key = conversationId || 'global';
    const trimmed = cleanText.trim();

    if (!trimmed) {
      return this.markCleared(key);
    }

    const prev = this.state.drafts[key];
    if (prev && prev.text === cleanText) {
      return prev;
    }

    const entry = {
      conversationId: key,
      project: project || prev?.project || '',
      title: title || prev?.title || 'Untitled session',
      text: cleanText,
      updatedAt: new Date().toISOString()
    };
    this.state.drafts[key] = entry;
    this.#save();
    return entry;
  }

  /**
   * Move cleared/sent draft into bounded history so it can still be recovered if needed.
   */
  markCleared(conversationId = 'global') {
    const key = conversationId || 'global';
    const existing = this.state.drafts[key];
    if (!existing) return null;

    if (existing.text && existing.text.trim()) {
      const top = this.state.history[0];
      if (!top || top.text !== existing.text || top.conversationId !== key) {
        this.state.history.unshift({
          ...existing,
          clearedAt: new Date().toISOString()
        });
        this.state.history = this.state.history.slice(0, MAX_HISTORY);
      }
    }
    delete this.state.drafts[key];
    this.#save();
    return existing;
  }

  deleteDraft(conversationId) {
    const key = conversationId || 'global';
    if (!this.state.drafts[key]) return false;
    delete this.state.drafts[key];
    this.#save();
    return true;
  }

  getDraft(conversationId = 'global') {
    const key = conversationId || 'global';
    return this.state.drafts[key] || null;
  }

  getLatestDraft() {
    const list = this.listDrafts();
    return list[0] || null;
  }

  listDrafts() {
    return Object.values(this.state.drafts).sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
  }

  listHistory() {
    return [...this.state.history];
  }

  snapshot() {
    return {
      settings: this.getSettings(),
      drafts: this.listDrafts(),
      history: this.listHistory(),
      filePath: this.filePath
    };
  }
}
