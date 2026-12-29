// OpenTNC Internal Flash (/flash) File Manager
// Uses OpenTNC v8.3+ LittleFS console commands over Web Serial.
/* global getSharedOpenTncClient, saveAs, trackPostHog, parseOpenTncMounts, validateOpenTncStoragePath */

(() => {
  const client = getSharedOpenTncClient();

  const MAX_FLASH_FILE_BYTES = 64 * 1024;
  const LARGE_FLASH_FILE_WARN_BYTES = 16 * 1024;
  const BINARY_EXTENSIONS = new Set([
    '.uf2',
    '.dfu',
    '.bin',
    '.hex',
    '.elf',
    '.exe',
    '.dll',
    '.so',
    '.dylib',
    '.zip',
    '.gz',
    '.tar',
    '.7z',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.pdf',
    '.wav',
    '.mp3',
  ]);

  let isBusy = false;
  let fsSupported = null; // null = unknown, true = supported, false = unsupported
  let availableMounts = ['/flash'];
  let currentDir = '/flash';
  let currentEntries = [];
  let autorunState = { enabled: false, path: '' };
  let editorOriginalPath = '';

  function showFilesAlert(type, message) {
    const el = document.getElementById('opentnc-files-alert');
    if (!el) return;
    if (!message) {
      el.hidden = true;
      return;
    }
    el.className = `alert-box ${type}`;
    el.textContent = message;
    el.hidden = false;
  }

  function setFilesStatusPill(text, state) {
    const pill = document.getElementById('opentnc-files-status-pill');
    if (!pill) return;
    pill.textContent = text;
    pill.className = `status-pill ${state}`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '—';
    if (bytes >= 1024) {
      return `${(bytes / 1024).toFixed(1)} KB (${bytes} B)`;
    }
    return `${bytes} B`;
  }

  function joinPath(dir, name) {
    const base = dir.replace(/\/+$/, '');
    const clean = name.replace(/^\/+/, '');
    return `${base}/${clean}`;
  }

  function parentDir(dir) {
    if (dir === '/flash' || dir === '/') return '/flash';
    const idx = dir.lastIndexOf('/');
    if (idx <= 0) return '/flash';
    const parent = dir.slice(0, idx);
    return parent.startsWith('/flash') ? parent : '/flash';
  }

  function validateStoragePath(path, options = {}) {
    return validateOpenTncStoragePath(path, {
      mounts: availableMounts,
      ...options,
    });
  }

  function hasBinaryExtension(fileName) {
    const dotIdx = fileName.lastIndexOf('.');
    if (dotIdx === -1) return false;
    return BINARY_EXTENSIONS.has(fileName.slice(dotIdx).toLowerCase());
  }

  async function decodeAndValidateFlashFile(file) {
    if (hasBinaryExtension(file.name)) {
      throw new Error(
        `"${file.name}" looks like a binary or firmware file. Only plain-text config/script files can be sent to OpenTNC storage.`
      );
    }
    if (file.size > MAX_FLASH_FILE_BYTES) {
      throw new Error(
        `"${file.name}" is ${formatBytes(file.size)}, which exceeds the 64 KB limit for OpenTNC text files.`
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.includes(0x00)) {
      throw new Error(
        `"${file.name}" appears to be a binary file (contains NUL bytes). Only plain-text files can be uploaded.`
      );
    }
    if (bytes.includes(0x04)) {
      throw new Error(
        `"${file.name}" contains Ctrl-D (0x04), which OpenTNC uses to end ASCII transfers. Remove 0x04 bytes before sending.`
      );
    }

    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`"${file.name}" is not valid UTF-8 plain text and cannot be uploaded.`);
    }
  }

  const LS_ERROR_RE = /^Can't\s+(list|open)/i;

  function findLsError(rawText, lsPath = '') {
    const expectedEcho = lsPath ? `ls ${lsPath}`.toLowerCase() : '';
    for (const rawLine of rawText.split(/\n/)) {
      const trimmed = rawLine.replace(/\r/g, '').trim();
      if (!trimmed || trimmed === 'cmd:') continue;
      if (
        trimmed.toLowerCase() === 'ls' ||
        (expectedEcho && trimmed.toLowerCase() === expectedEcho)
      ) {
        continue;
      }
      if (LS_ERROR_RE.test(trimmed) || /^Unknown command:/i.test(trimmed)) {
        return trimmed;
      }
    }
    return null;
  }

  function parseLsOutput(rawText, dirPath) {
    const lines = rawText.split(/\n/);
    const entries = [];
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r/g, '');
      const trimmed = line.trim();
      if (!trimmed || trimmed === 'cmd:') continue;
      if (
        trimmed.toLowerCase() === `ls ${dirPath}`.toLowerCase() ||
        trimmed.toLowerCase() === 'ls'
      ) {
        continue;
      }
      if (LS_ERROR_RE.test(trimmed)) {
        throw new Error(trimmed);
      }

      const dirMatch = trimmed.match(/^D\s+(.+)$/);
      if (dirMatch) {
        const name = dirMatch[1].trim();
        if (name && name !== '.' && name !== '..') {
          entries.push({ type: 'dir', name, size: null });
        }
        continue;
      }

      const fileMatch = trimmed.match(/^(\d+)\s+(.+)$/);
      if (fileMatch) {
        entries.push({
          type: 'file',
          name: fileMatch[2].trim(),
          size: parseInt(fileMatch[1], 10),
        });
      }
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return entries;
  }

  function parsePrintOutput(rawText, filePath) {
    const cleaned = rawText.replace(/\r/g, '');
    const lines = cleaned.split('\n');
    if (lines.length > 0 && lines[0].trim().toLowerCase() === `print ${filePath}`.toLowerCase()) {
      lines.shift();
    }
    if (lines.length > 0 && /^\s*cmd:\s*$/i.test(lines[lines.length - 1])) {
      lines.pop();
    } else if (lines.length > 0) {
      lines[lines.length - 1] = lines[lines.length - 1].replace(/cmd:\s*$/i, '');
    }
    const body = lines.join('\n');
    if (/^Can't open\b/i.test(body.trim())) {
      throw new Error(body.trim());
    }
    return body;
  }

  function parseAutorunOutput(rawText) {
    const lines = rawText.replace(/\r/g, '').split('\n');
    for (const line of lines) {
      const match = line.trim().match(/^is\s+(ON|OFF)(?:\s+(.*))?$/i);
      if (match) {
        return {
          enabled: match[1].toUpperCase() === 'ON',
          path: (match[2] || '').trim(),
        };
      }
    }
    return { enabled: false, path: '' };
  }

  async function withExpertMode(fn) {
    const modeResp = await client.sendCommand('mode expert');
    const priorMatch = modeResp.match(/was\s+(Normal|Expert)/i);
    const priorMode = priorMatch ? priorMatch[1] : null;
    try {
      return await fn();
    } finally {
      if (priorMode && priorMode.toLowerCase() !== 'expert' && client.isConnected) {
        await client.sendCommand(`mode ${priorMode.toLowerCase()}`).catch(() => {});
      }
    }
  }

  function getEditorByteCount() {
    const textarea = document.getElementById('files-editor-content');
    if (!textarea) return 0;
    return new TextEncoder().encode(textarea.value).length;
  }

  function updateEditorByteCount() {
    const badge = document.getElementById('files-editor-bytes');
    const saveBtn = document.getElementById('btn-files-save');
    const bytes = getEditorByteCount();
    const overLimit = bytes > MAX_FLASH_FILE_BYTES;
    const nearLimit = !overLimit && bytes > LARGE_FLASH_FILE_WARN_BYTES;

    if (badge) {
      badge.textContent = overLimit ? `${bytes} bytes (max 64 KB exceeded)` : `${bytes} bytes`;
      badge.classList.toggle('is-error', overLimit);
      badge.classList.toggle('is-warning', nearLimit);
    }
    if (saveBtn) {
      saveBtn.disabled = isBusy || !client.isConnected || fsSupported !== true || overLimit;
    }
  }

  function setEditorState(path, content, originalPath = path) {
    const editorPane = document.getElementById('files-editor-pane');
    const pathInput = document.getElementById('files-editor-path');
    const contentInput = document.getElementById('files-editor-content');
    if (pathInput) pathInput.value = path;
    if (contentInput) contentInput.value = content;
    if (editorPane) editorPane.hidden = !path && !content;
    editorOriginalPath = originalPath;
    updateEditorByteCount();
  }

  async function runExpertFsCommand(cmd, errorPattern, timeoutMs = 2500) {
    return withExpertMode(async () => {
      const out = await client.sendCommand(cmd, { timeoutMs });
      if (errorPattern && errorPattern.test(out)) {
        throw new Error(out.trim());
      }
      return out;
    });
  }

  function renderAutorunBar() {
    const bar = document.getElementById('files-autorun-bar');
    const textEl = document.getElementById('files-autorun-status');
    const disableBtn = document.getElementById('btn-files-disable-autorun');
    if (!bar || !textEl) return;

    const show = client.isConnected && fsSupported === true;
    bar.hidden = !show;
    if (!show) return;

    if (autorunState.enabled && autorunState.path) {
      textEl.textContent = `Boot Autorun: ON (${autorunState.path})`;
      if (disableBtn) disableBtn.hidden = false;
    } else if (autorunState.path) {
      textEl.textContent = `Boot Autorun: OFF (last path: ${autorunState.path})`;
      if (disableBtn) disableBtn.hidden = true;
    } else {
      textEl.textContent = 'Boot Autorun: OFF';
      if (disableBtn) disableBtn.hidden = true;
    }
  }

  function renderDirectoryTable() {
    const tbody = document.getElementById('files-table-body');
    const pathEl = document.getElementById('files-current-path');
    const emptyEl = document.getElementById('files-empty-hint');
    if (pathEl) pathEl.textContent = currentDir;
    if (!tbody) return;

    tbody.textContent = '';

    if (!client.isConnected || fsSupported !== true) {
      if (emptyEl) emptyEl.hidden = true;
      return;
    }

    if (currentEntries.length === 0) {
      if (emptyEl) emptyEl.hidden = false;
      return;
    }
    if (emptyEl) emptyEl.hidden = true;

    for (const entry of currentEntries) {
      const tr = document.createElement('tr');
      const fullPath = joinPath(currentDir, entry.name);

      const nameTd = document.createElement('td');
      nameTd.className = 'files-name-cell';
      const nameBtn = document.createElement('button');
      nameBtn.type = 'button';
      nameBtn.className = 'files-entry-link';
      nameBtn.textContent = entry.type === 'dir' ? `📁 ${entry.name}/` : `📄 ${entry.name}`;
      nameBtn.disabled = isBusy;
      nameBtn.addEventListener('click', () => {
        if (entry.type === 'dir') {
          navigateToDir(fullPath);
        } else {
          openFileInEditor(fullPath);
        }
      });
      nameTd.appendChild(nameBtn);

      if (autorunState.enabled && autorunState.path === fullPath) {
        const tag = document.createElement('span');
        tag.className = 'files-autorun-badge';
        tag.textContent = 'AUTORUN';
        nameTd.appendChild(tag);
      }

      const sizeTd = document.createElement('td');
      sizeTd.className = 'files-size-cell';
      sizeTd.textContent = entry.type === 'dir' ? 'Directory' : formatBytes(entry.size);

      const actionsTd = document.createElement('td');
      actionsTd.className = 'files-actions-cell';

      const addActionBtn = (label, className, onClick, title = '') => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn ${className} btn-table-action`;
        btn.textContent = label;
        if (title) btn.title = title;
        btn.disabled = isBusy;
        btn.addEventListener('click', onClick);
        actionsTd.appendChild(btn);
      };

      if (entry.type === 'dir') {
        addActionBtn('Open', 'btn-secondary', () => navigateToDir(fullPath));
        if (fullPath.length <= 31) {
          addActionBtn(
            'Run at Boot',
            'btn-secondary',
            () => setAutorunTarget(fullPath, true),
            'Run all command files in this directory 10s after boot (v8.4+)'
          );
        }
        addActionBtn('Rename', 'btn-secondary', () => renameEntry(fullPath, entry.name));
        addActionBtn('Delete', 'btn-danger', () => deleteEntry(fullPath, true));
      } else {
        addActionBtn('Edit', 'btn-secondary', () => openFileInEditor(fullPath));
        addActionBtn(
          'Run Now',
          'btn-secondary',
          () => runScriptFile(fullPath),
          'Execute commands right now'
        );
        if (fullPath.length <= 31) {
          addActionBtn(
            'Run at Boot',
            'btn-secondary',
            () => setAutorunTarget(fullPath, false),
            'Run automatically 10s after boot'
          );
        }
        addActionBtn('Rename', 'btn-secondary', () => renameEntry(fullPath, entry.name));
        addActionBtn('Delete', 'btn-danger', () => deleteEntry(fullPath, false));
      }

      tr.appendChild(nameTd);
      tr.appendChild(sizeTd);
      tr.appendChild(actionsTd);
      tbody.appendChild(tr);
    }
  }

  function setUiState() {
    const connected = client.isConnected;
    const ready = connected && fsSupported === true;
    const card = document.getElementById('opentnc-files-card');
    const placeholder = document.getElementById('opentnc-files-placeholder');
    const workspace = document.getElementById('files-workspace');

    // Show placeholder when disconnected; hide card only when connected to a board without /flash.
    if (card) card.hidden = connected && fsSupported === false;
    if (placeholder) placeholder.hidden = connected;
    if (workspace) workspace.hidden = !ready;

    const toolbarIds = [
      'btn-files-refresh',
      'btn-files-new-file',
      'btn-files-new-dir',
      'btn-files-upload',
      'btn-files-disable-autorun',
    ];
    for (const id of toolbarIds) {
      const el = document.getElementById(id);
      if (el) el.disabled = isBusy || !ready;
    }

    const upBtn = document.getElementById('btn-files-up');
    if (upBtn) upBtn.disabled = isBusy || !ready || currentDir === '/flash';

    const editorPath = document.getElementById('files-editor-path');
    const editorContent = document.getElementById('files-editor-content');
    const saveBtn = document.getElementById('btn-files-save');
    const downloadBtn = document.getElementById('btn-files-download');
    const clearBtn = document.getElementById('btn-files-clear-editor');

    if (editorPath) editorPath.disabled = isBusy || !ready;
    if (editorContent) editorContent.disabled = isBusy || !ready;
    if (saveBtn) saveBtn.disabled = isBusy || !ready || getEditorByteCount() > MAX_FLASH_FILE_BYTES;
    if (downloadBtn) downloadBtn.disabled = isBusy || !ready;
    if (clearBtn) clearBtn.disabled = isBusy || !ready;

    renderAutorunBar();
    renderDirectoryTable();
  }

  async function refreshFilesystem({ probe = false } = {}) {
    if (!client.isConnected) return;

    await withExpertMode(async () => {
      if (probe || fsSupported === null) {
        const mountsOut = await client.sendCommand('ls', { timeoutMs: 2500 });
        const mounts = /Unknown command:/i.test(mountsOut) ? [] : parseOpenTncMounts(mountsOut);
        if (mounts.length === 0) {
          fsSupported = false;
          availableMounts = ['/flash'];
          currentEntries = [];
          return;
        }
        fsSupported = true;
        availableMounts = mounts;
        const underMount = availableMounts.some(
          (m) => currentDir === m || currentDir.startsWith(`${m}/`)
        );
        if (!underMount) {
          currentDir = availableMounts[0];
        }
      }

      const lsOut = await client.sendCommand(`ls ${currentDir}`, { timeoutMs: 3500 });
      currentEntries = parseLsOutput(lsOut, currentDir);

      const autorunOut = await client.sendCommand('autorun', { timeoutMs: 2000 });
      autorunState = parseAutorunOutput(autorunOut);
    });
  }

  async function runBusyTask(statusText, taskFn) {
    if (isBusy || !client.isConnected) return;
    try {
      isBusy = true;
      setFilesStatusPill(statusText, 'ready');
      setUiState();
      await taskFn();
      setFilesStatusPill('Ready', 'connected');
    } catch (err) {
      showFilesAlert('error', err.message || String(err));
      setFilesStatusPill(
        client.isConnected ? 'Ready' : 'Disconnected',
        client.isConnected ? 'connected' : 'disconnected'
      );
    } finally {
      isBusy = false;
      setUiState();
    }
  }

  function resetFilesState() {
    fsSupported = null;
    availableMounts = ['/flash'];
    currentDir = '/flash';
    currentEntries = [];
    autorunState = { enabled: false, path: '' };
    setEditorState('', '', '');
    showFilesAlert(null, '');
    setFilesStatusPill('Disconnected', 'disconnected');
    setUiState();
  }

  async function navigateToDir(dirPath) {
    showFilesAlert(null, '');
    const previousDir = currentDir;
    currentDir = dirPath;
    await runBusyTask('Listing...', async () => {
      try {
        await refreshFilesystem();
      } catch (err) {
        currentDir = previousDir;
        throw err;
      }
    });
  }

  async function openFileInEditor(filePath) {
    showFilesAlert(null, '');
    await runBusyTask('Reading...', async () => {
      const content = await withExpertMode(async () => {
        const out = await client.sendCommand(`print ${filePath}`, { timeoutMs: 5000 });
        return parsePrintOutput(out, filePath);
      });
      setEditorState(filePath, content, filePath);
    });
  }

  async function writeFileToFlash(targetPath, rawContent, { confirmOverwrite = true } = {}) {
    const pathErr = validateStoragePath(targetPath, { label: 'File path' });
    if (pathErr) {
      throw new Error(pathErr);
    }
    const byteLength = new TextEncoder().encode(rawContent).length;
    if (byteLength > MAX_FLASH_FILE_BYTES) {
      throw new Error(
        `File is ${formatBytes(byteLength)}, which exceeds the 64 KB limit for OpenTNC files.`
      );
    }
    if (rawContent.includes('\x04')) {
      throw new Error(
        'File contains Ctrl-D (0x04), which OpenTNC uses to end ASCII transfers. Remove 0x04 bytes before sending.'
      );
    }

    const dir = targetPath.slice(0, targetPath.lastIndexOf('/')) || '/flash';
    const fileName = targetPath.slice(targetPath.lastIndexOf('/') + 1);
    const existsInCurrent =
      dir === currentDir && currentEntries.some((e) => e.type === 'file' && e.name === fileName);

    if (confirmOverwrite && existsInCurrent) {
      const ok = window.confirm(`"${targetPath}" already exists on /flash. Overwrite it?`);
      if (!ok) return false;
    }

    await withExpertMode(async () => {
      // LOAD refuses to overwrite existing files; remove first if present.
      const lsCheck = await client.sendCommand(`ls ${targetPath}`, { timeoutMs: 2500 });
      const lsErr = findLsError(lsCheck, targetPath);
      if (lsErr && /^Unknown command:/i.test(lsErr)) {
        throw new Error(lsErr);
      }
      if (!lsErr) {
        const rmOut = await client.sendCommand(`rm ${targetPath}`, { timeoutMs: 2500 });
        if (/Can't unlink/i.test(rmOut)) {
          throw new Error(rmOut.trim());
        }
      }

      await client.loadFile(targetPath, rawContent, {
        onProgress: (sent, total) => {
          const pct = total > 0 ? Math.round((sent / total) * 100) : 100;
          setFilesStatusPill(`Sending ${pct}%`, 'ready');
        },
      });
    });

    await refreshFilesystem();
    return true;
  }

  async function saveEditorToFlash() {
    showFilesAlert(null, '');
    const pathInput = document.getElementById('files-editor-path');
    const contentInput = document.getElementById('files-editor-content');
    const targetPath = (pathInput?.value || '').trim();
    const content = contentInput?.value ?? '';

    await runBusyTask('Saving...', async () => {
      const saved = await writeFileToFlash(targetPath, content, {
        confirmOverwrite: targetPath !== editorOriginalPath,
      });
      if (saved) {
        editorOriginalPath = targetPath;
        showFilesAlert(
          'success',
          `Saved ${targetPath} (${new TextEncoder().encode(content).length} bytes).`
        );
        trackPostHog('opentnc_files_save');
      }
    });
  }

  async function sendLocalFileToFlash(file) {
    if (!file) return;
    showFilesAlert(null, '');

    let text;
    try {
      text = await decodeAndValidateFlashFile(file);
    } catch (err) {
      showFilesAlert('error', err.message || String(err));
      return;
    }

    if (file.size === 0) {
      const ok = window.confirm(
        `"${file.name}" is empty (0 bytes). Upload it to ${currentDir} anyway?`
      );
      if (!ok) return;
    } else if (file.size > LARGE_FLASH_FILE_WARN_BYTES) {
      const estSeconds = Math.max(1, Math.ceil((file.size / 64) * 0.012));
      const ok = window.confirm(
        `"${file.name}" is ${formatBytes(file.size)} and will take ~${estSeconds}s to stream over serial. Continue?`
      );
      if (!ok) return;
    }

    const cleanName = file.name.replace(/\s+/g, '_');
    const targetPath = joinPath(currentDir, cleanName);

    await runBusyTask('Sending...', async () => {
      const saved = await writeFileToFlash(targetPath, text, { confirmOverwrite: true });
      if (saved) {
        setEditorState(targetPath, text, targetPath);
        showFilesAlert('success', `Saved ${targetPath} (${file.size} bytes).`);
        trackPostHog('opentnc_files_upload');
      }
    });
  }

  async function createDirectory() {
    showFilesAlert(null, '');
    const name = window.prompt(`Create new folder inside ${currentDir}:`, '');
    if (!name) return;
    const trimmed = name.trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed || /\s|\//.test(trimmed)) {
      showFilesAlert('error', 'Folder name must be a single name with no spaces or slashes.');
      return;
    }
    const targetPath = joinPath(currentDir, trimmed);

    await runBusyTask('Creating...', async () => {
      await runExpertFsCommand(`mkdir ${targetPath}`, /Can't create/i);
      await refreshFilesystem();
      showFilesAlert('success', `Created directory ${targetPath}.`);
    });
  }

  async function renameEntry(oldPath, currentName) {
    showFilesAlert(null, '');
    const nextInput = window.prompt(`Rename or move "${oldPath}" to:`, oldPath);
    if (!nextInput) return;
    const nextPath = nextInput.trim();
    if (nextPath === oldPath) return;
    const pathErr = validateStoragePath(nextPath, { label: 'Destination path' });
    if (pathErr) {
      showFilesAlert('error', pathErr);
      return;
    }

    await runBusyTask('Moving...', async () => {
      await runExpertFsCommand(`mv ${oldPath} ${nextPath}`, /Can't move/i);
      if (editorOriginalPath === oldPath) {
        editorOriginalPath = nextPath;
        const pathInput = document.getElementById('files-editor-path');
        if (pathInput) pathInput.value = nextPath;
      }
      await refreshFilesystem();
      showFilesAlert('success', `Renamed "${currentName}" to ${nextPath}.`);
    });
  }

  async function deleteEntry(targetPath, isDir) {
    showFilesAlert(null, '');
    const extra = isDir ? ' (The directory must be empty.)' : '';
    if (!window.confirm(`Delete "${targetPath}" from /flash?${extra}`)) return;

    await runBusyTask('Deleting...', async () => {
      await runExpertFsCommand(`rm ${targetPath}`, /Can't unlink/i);
      if (editorOriginalPath === targetPath) {
        editorOriginalPath = '';
      }
      await refreshFilesystem();
      showFilesAlert('success', `Deleted ${targetPath}.`);
    });
  }

  async function runScriptFile(filePath) {
    showFilesAlert(null, '');
    if (
      !window.confirm(
        `Execute all commands in "${filePath}" on the connected OpenTNC?\n\nNote: Commands take effect immediately in RAM unless the script also includes SAVE!.`
      )
    ) {
      return;
    }

    await runBusyTask('Running...', async () => {
      const output = await withExpertMode(async () => {
        const out = await client.sendCommand(`run ${filePath}`, { timeoutMs: 8000 });
        return out.replace(/\r/g, '').trim();
      });
      const lines = output
        .split('\n')
        .filter(
          (l) =>
            l.trim() &&
            l.trim().toLowerCase() !== `run ${filePath}`.toLowerCase() &&
            !/^cmd:$/i.test(l.trim())
        );
      const summary = lines.length > 0 ? `\n\nOutput:\n${lines.join('\n')}` : '';
      await refreshFilesystem();
      await window.refreshOpenTncConfig?.();
      showFilesAlert('success', `Executed ${filePath}.${summary}`);
      trackPostHog('opentnc_files_run');
    });
  }

  const AUTORUN_ERROR_RE =
    /Unknown command:|Syntax:|Incorrect|Can't\b|Too long|Error\b|Failed|is not a file/i;

  async function applyAutorunCommand(autorunCmd) {
    await withExpertMode(async () => {
      const autorunOut = await client.sendCommand(autorunCmd, { timeoutMs: 2500 });
      if (AUTORUN_ERROR_RE.test(autorunOut)) {
        throw new Error(autorunOut.replace(/\r/g, '').trim());
      }
      const saveOut = await client.sendCommand('save!', { timeoutMs: 4000 });
      if (AUTORUN_ERROR_RE.test(saveOut)) {
        throw new Error(saveOut.replace(/\r/g, '').trim());
      }
    });
    await refreshFilesystem();
    window.syncOpenTncAutorunUi?.({
      enabled: autorunState.enabled,
      path: autorunState.path,
    });
  }

  async function setAutorunTarget(targetPath, isDir = false) {
    showFilesAlert(null, '');
    const pathErr = validateStoragePath(targetPath, {
      maxLength: 31,
      label: 'AUTORun path',
      allowDirectory: isDir,
    });
    if (pathErr) {
      showFilesAlert('error', pathErr);
      return;
    }
    const confirmMsg = isDir
      ? `Set directory "${targetPath}" as the boot Autorun path and save to parameter flash (SAVE!)?\n\nOn OpenTNC v8.4+, all command files inside this directory will execute 10 seconds after each boot (order is not guaranteed; subdirectories are ignored).`
      : `Set "${targetPath}" as the boot Autorun script and save to parameter flash (SAVE!)?\n\nOpenTNC will execute this file 10 seconds after each boot.`;
    if (!window.confirm(confirmMsg)) {
      return;
    }

    await runBusyTask('Saving Autorun...', async () => {
      await applyAutorunCommand(`autorun ${targetPath}`);
      if (!autorunState.enabled || autorunState.path !== targetPath) {
        throw new Error(`OpenTNC did not enable Autorun for ${targetPath}.`);
      }
      showFilesAlert('success', `Boot Autorun enabled for ${targetPath} and saved.`);
      trackPostHog('opentnc_files_autorun_set');
    });
  }

  async function disableAutorun() {
    showFilesAlert(null, '');
    if (!window.confirm('Disable boot Autorun and save (SAVE!)?')) return;

    await runBusyTask('Disabling...', async () => {
      await applyAutorunCommand('autorun off');
      if (autorunState.enabled) {
        throw new Error('OpenTNC did not disable Autorun.');
      }
      showFilesAlert('success', 'Boot Autorun disabled and saved.');
    });
  }

  function startNewFileInEditor() {
    showFilesAlert(null, '');
    setEditorState(joinPath(currentDir, 'startup.cfg'), '', '');
    document.getElementById('files-editor-path')?.focus();
  }

  function saveEditorToPc() {
    const pathInput = document.getElementById('files-editor-path');
    const contentInput = document.getElementById('files-editor-content');
    const targetPath = (pathInput?.value || '/flash/script.cfg').trim();
    const fileName = targetPath.split('/').pop() || 'script.cfg';
    const blob = new Blob([contentInput?.value ?? ''], { type: 'text/plain;charset=utf-8' });
    if (typeof saveAs === 'function') {
      saveAs(blob, fileName);
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    }
  }

  async function refreshOpenTncFilesView({ forceProbe = false } = {}) {
    if (!client.isConnected) {
      resetFilesState();
      return;
    }
    if ((forceProbe || fsSupported === null) && !isBusy) {
      if (forceProbe) currentDir = '/flash';
      await runBusyTask('Loading...', async () => {
        await refreshFilesystem({ probe: true });
      });
    }
  }

  window.refreshOpenTncFilesView = refreshOpenTncFilesView;
  window.resetOpenTncFilesView = resetFilesState;
  window.getOpenTncMounts = () => availableMounts.slice();
  window.syncOpenTncFilesAutorunUi = ({ enabled, path }) => {
    autorunState = {
      enabled: Boolean(enabled),
      path: path || '',
    };
    renderAutorunBar();
    renderDirectoryTable();
  };

  document.addEventListener('DOMContentLoaded', () => {
    setFilesStatusPill('Disconnected', 'disconnected');
    setUiState();

    document
      .getElementById('btn-files-refresh')
      ?.addEventListener('click', () => runBusyTask('Refreshing...', () => refreshFilesystem()));
    document
      .getElementById('btn-files-up')
      ?.addEventListener('click', () => navigateToDir(parentDir(currentDir)));
    document.getElementById('btn-files-new-file')?.addEventListener('click', startNewFileInEditor);
    document.getElementById('btn-files-new-dir')?.addEventListener('click', createDirectory);

    const fileInput = document.getElementById('files-upload-input');
    document.getElementById('btn-files-upload')?.addEventListener('click', () => {
      if (fileInput) {
        fileInput.value = '';
        fileInput.click();
      }
    });
    fileInput?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) {
        sendLocalFileToFlash(file);
      }
    });

    document.getElementById('btn-files-disable-autorun')?.addEventListener('click', disableAutorun);
    document.getElementById('btn-files-save')?.addEventListener('click', saveEditorToFlash);
    document.getElementById('btn-files-download')?.addEventListener('click', saveEditorToPc);
    document
      .getElementById('btn-files-clear-editor')
      ?.addEventListener('click', () => setEditorState('', '', ''));

    document
      .getElementById('files-editor-content')
      ?.addEventListener('input', updateEditorByteCount);

    client.onConnectionChange((connected) => {
      if (!connected) {
        resetFilesState();
      }
    });
  });
})();
