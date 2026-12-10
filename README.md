# agy-draft-tray (Draft & Tray Guard)

A lightweight, non-invasive **Google Antigravity 2.0** plugin (zero `app.asar` modification, zero external npm dependencies) that solves two daily pain points:

1. **Auto-Save & Auto-Restore Half-Written Prompts**
   - Connects to Antigravity's local `DevToolsActivePort` CDP endpoint and atomically persists unsent prompt drafts to `~/.gemini/antigravity/plugin_data/agy-draft-tray/state.json`.
   - Automatically restores your latest unsent draft when Antigravity restarts after an unexpected crash or closure, and keeps a 25-entry recent history in the **Draft & Tray Guard** sidecar panel.

2. **Windows System Tray & Close Protection**
   - Spawns a native Windows `NotifyIcon` tray icon (left-click to show/hide Antigravity, right-click for `Show / Restore Antigravity`, `Minimize to Tray`, and `Quit Antigravity`).
   - Registers a non-invasive `beforeunload` close guard via CDP so accidental window closes are intercepted instead of silently terminating active work.

## Requirements

- **Node.js `>= 20.0.0`** (uses native `WebSocket` and `node:test`)
- **Windows** (for the native system tray helper; prompt draft auto-save works cross-platform)

## Installation

```powershell
agy plugin install D:\Antigravity\projects\agy-draft-tray
agy plugin enable agy-draft-tray
```

Or copy/symlink the repository into `%USERPROFILE%\.gemini\config\plugins\agy-draft-tray\` and restart Antigravity.

## Development & Tests

```powershell
node --test test/*.test.mjs
```

## License

MIT
