// OpenTNC Web Flasher Logic
// Supports RP2040 / RP2350 UF2 flashing (Web Serial bootloader trigger + File System Access API / download fallback)
// and BlackPill STM32 WebUSB DFU flashing.
/* global OpenTncSerialClient, getSharedOpenTncClient, renderReleaseMetaHtml, buildDiagnosticReport, attachDiagnosticCopyButton */

const UF2_MAGIC_START0 = 0x0a324655;
const UF2_MAGIC_START1 = 0x9e5d5157;
const UF2_MAGIC_END = 0x0ab16f30;
const UF2_FAMILY_FLAG = 0x00002000;

const UF2_FAMILIES = {
  0xe48bff56: 'RP2040',
  0xe48bff57: 'RP2350 (Absolute)',
  0xe48bff58: 'RP2350 (Data)',
  0xe48bff59: 'RP2350 (ARM-S)',
  0xe48bff5a: 'RP2350 (RISC-V)',
  0xe48bff5b: 'RP2350 (ARM-NS)',
};

const BOARDS = {
  na6d: {
    id: 'na6d',
    name: 'NA6D OpenTNC',
    chip: 'RP2040',
    mode: 'uf2',
    files: {},
  },
  pico: {
    id: 'pico',
    name: 'Raspberry Pi Pico',
    chip: 'RP2040',
    mode: 'uf2',
    files: {},
  },
  'pico-w': {
    id: 'pico-w',
    name: 'Raspberry Pi Pico W',
    chip: 'RP2040',
    mode: 'uf2',
    files: {},
  },
  pico2: {
    id: 'pico2',
    name: 'Raspberry Pi Pico 2',
    chip: 'RP2350',
    mode: 'uf2',
    files: {},
  },
  'pico2-w': {
    id: 'pico2-w',
    name: 'Raspberry Pi Pico 2 W',
    chip: 'RP2350',
    mode: 'uf2',
    files: {},
  },
  kf7psm: {
    id: 'kf7psm',
    name: 'KF7PSM OpenTNC',
    chip: 'RP2040',
    mode: 'uf2',
    files: {},
  },
  blackpill: {
    id: 'blackpill',
    name: 'BlackPill (STM32)',
    chip: 'STM32',
    mode: 'dfu',
    files: {},
  },
};

let selectedBoardId = 'na6d';
let customFirmwareFile = null;
let blackpillDfuDevice = null;
let blackpillXferSize = 1024;
let isBusy = false;
let openTncReleases = {};
let detectedFlashVersionInfo = null;

function showAlert(type, message) {
  const el = document.getElementById('opentnc-alert');
  if (!el) return;
  el.className = `alert-box ${type}`;
  el.textContent = message;
  el.hidden = false;
}

function hideAlert() {
  const el = document.getElementById('opentnc-alert');
  if (el) el.hidden = true;
}

function showWriteAlert(type, message) {
  const el = document.getElementById('opentnc-write-alert');
  if (!el) return;
  el.className = `alert-box details-form-row ${type}`;
  el.textContent = message;
  el.hidden = false;
}

function hideWriteAlert() {
  const el = document.getElementById('opentnc-write-alert');
  if (el) el.hidden = true;
}

function setStatusPill(text, state) {
  const pill = document.getElementById('opentnc-status');
  if (!pill) return;
  pill.textContent = text;
  const cls =
    state === 'connected'
      ? 'status-connected'
      : state === 'disconnected'
        ? 'status-disconnected'
        : 'status-ready';
  pill.className = `status-pill ${cls}`;
}

function setProgress(percent, statusText) {
  const container = document.getElementById('opentnc-progress-container');
  const bar = document.getElementById('opentnc-progress');
  const label = document.getElementById('opentnc-progress-status');
  if (!container || !bar || !label) return;
  container.style.display = 'block';
  bar.max = 100;
  bar.value = percent;
  label.textContent = statusText;
}

function setBusy(busy) {
  isBusy = busy;
  const ids = [
    'btn-serial-bootloader',
    'btn-serial-check-version',
    'btn-flash-uf2-drive',
    'btn-download-uf2',
    'btn-connect-blackpill',
  ];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.disabled = busy;
  }
  document.querySelectorAll('.board-card').forEach((btn) => {
    btn.disabled = busy;
  });

  const flashBp = document.getElementById('btn-flash-blackpill');
  const leaveBp = document.getElementById('btn-leave-blackpill-dfu');
  const hasBp = Boolean(blackpillDfuDevice);
  if (flashBp) flashBp.disabled = busy || !hasBp;
  if (leaveBp) leaveBp.disabled = busy || !hasBp;
}

function inspectUf2Buffer(buffer) {
  if (buffer.byteLength < 512 || buffer.byteLength % 512 !== 0) {
    return { valid: false, reason: 'File size is not a multiple of 512 bytes.' };
  }
  const blockCount = buffer.byteLength / 512;
  const view = new DataView(buffer);
  const magic0 = view.getUint32(0, true);
  const magic1 = view.getUint32(4, true);
  const magicEnd = view.getUint32(508, true);
  if (magic0 !== UF2_MAGIC_START0 || magic1 !== UF2_MAGIC_START1 || magicEnd !== UF2_MAGIC_END) {
    return { valid: false, reason: 'Invalid UF2 magic header.' };
  }

  const numBlocks = view.getUint32(24, true);
  if (numBlocks > 0 && numBlocks !== blockCount) {
    return {
      valid: false,
      reason: `UF2 block count mismatch (header says ${numBlocks}, file has ${blockCount}).`,
    };
  }

  // Verify magic bytes across all 512-byte blocks
  for (let i = 1; i < blockCount; i++) {
    const base = i * 512;
    if (
      view.getUint32(base, true) !== UF2_MAGIC_START0 ||
      view.getUint32(base + 4, true) !== UF2_MAGIC_START1 ||
      view.getUint32(base + 508, true) !== UF2_MAGIC_END
    ) {
      return { valid: false, reason: `Corrupted UF2 block header at block ${i}.` };
    }
  }

  const flags = view.getUint32(8, true);
  const familyId = (flags & UF2_FAMILY_FLAG) !== 0 ? view.getUint32(28, true) : null;
  const familyName =
    familyId !== null ? UF2_FAMILIES[familyId] || `0x${familyId.toString(16)}` : null;
  const chipFamily =
    familyId === 0xe48bff56
      ? 'RP2040'
      : familyId && familyId >= 0xe48bff57 && familyId <= 0xe48bff5b
        ? 'RP2350'
        : null;
  return { valid: true, familyId, familyName, chipFamily };
}

function parseInfoUf2(text) {
  const lines = text.split(/\r?\n/);
  let model = '';
  let boardId = '';
  for (const line of lines) {
    if (line.startsWith('Model:')) model = line.slice(6).trim();
    if (line.startsWith('Board-ID:')) boardId = line.slice(9).trim();
  }
  const upper = `${model} ${boardId}`.toUpperCase();
  let detectedChip = null;
  if (upper.includes('RP2350') || upper.includes('PICO 2')) {
    detectedChip = 'RP2350';
  } else if (upper.includes('RP2040') || upper.includes('RP2')) {
    detectedChip = 'RP2040';
  }
  return { model, boardId, detectedChip, raw: text.trim() };
}

function parseDfuSeBuffer(buffer) {
  const view = new DataView(buffer);
  const decoder = new TextDecoder('ascii');
  if (buffer.byteLength < 11) {
    throw new Error('DFU file is too small.');
  }
  const sig = decoder.decode(new Uint8Array(buffer, 0, 5));
  if (sig !== 'DfuSe') {
    return [{ address: 0x08000000, data: buffer }];
  }
  const numTargets = view.getUint8(10);
  let offset = 11;
  const elements = [];

  for (let t = 0; t < numTargets; t++) {
    if (offset + 274 > buffer.byteLength) {
      throw new Error('Truncated DfuSe target header.');
    }
    const targetSig = decoder.decode(new Uint8Array(buffer, offset, 6));
    if (targetSig !== 'Target') {
      throw new Error('Invalid DfuSe target header.');
    }
    const numElements = view.getUint32(offset + 270, true);
    offset += 274;
    for (let e = 0; e < numElements; e++) {
      if (offset + 8 > buffer.byteLength) {
        throw new Error('Truncated DfuSe element header.');
      }
      const address = view.getUint32(offset, true);
      const size = view.getUint32(offset + 4, true);
      offset += 8;
      if (size > buffer.byteLength - offset) {
        throw new Error('Truncated DfuSe element payload.');
      }
      elements.push({
        address,
        data: buffer.slice(offset, offset + size),
      });
      offset += size;
    }
  }
  if (elements.length === 0) {
    throw new Error('DfuSe file contains no flashable elements.');
  }
  return elements;
}

function getSelectedFirmwareUrl() {
  const select = document.getElementById('opentnc-firmware-select');
  const board = BOARDS[selectedBoardId];
  if (!select || !board || select.value === 'custom') return null;
  return board.files[select.value] || null;
}

function getSelectedFirmwareFilename() {
  if (customFirmwareFile) return customFirmwareFile.name;
  const url = getSelectedFirmwareUrl();
  return url ? url.split('/').pop() : 'firmware.uf2';
}

function resetBlackpillState(closeDevice = false) {
  if (closeDevice && blackpillDfuDevice) {
    try {
      blackpillDfuDevice.close();
    } catch {
      // Ignore close errors
    }
  }
  blackpillDfuDevice = null;
  blackpillXferSize = 1024;
  const infoBox = document.getElementById('blackpill-device-info');
  if (infoBox) {
    infoBox.style.display = 'none';
    infoBox.textContent = '';
  }
  const flashBtn = document.getElementById('btn-flash-blackpill');
  const leaveBtn = document.getElementById('btn-leave-blackpill-dfu');
  if (flashBtn) flashBtn.disabled = true;
  if (leaveBtn) leaveBtn.disabled = true;
}

async function revalidateCustomFile() {
  const warnEl = document.getElementById('uf2-validation-warning');
  const infoEl = document.getElementById('opentnc-file-info');
  if (!customFirmwareFile) {
    if (warnEl) warnEl.hidden = true;
    return;
  }

  const board = BOARDS[selectedBoardId];
  const nameLower = customFirmwareFile.name.toLowerCase();

  if (board.mode === 'uf2' && !nameLower.endsWith('.uf2')) {
    customFirmwareFile = null;
    if (warnEl) warnEl.hidden = true;
    return;
  }
  if (board.mode === 'dfu' && !nameLower.endsWith('.dfu') && !nameLower.endsWith('.bin')) {
    customFirmwareFile = null;
    if (warnEl) warnEl.hidden = true;
    return;
  }

  if (infoEl) {
    infoEl.textContent = `Selected: ${customFirmwareFile.name} (${Math.round(customFirmwareFile.size / 1024)} KB)`;
  }
  if (warnEl) warnEl.hidden = true;

  if (board.mode === 'uf2') {
    const buf = await customFirmwareFile.arrayBuffer();
    const check = inspectUf2Buffer(buf);
    if (!check.valid) {
      if (warnEl) {
        warnEl.textContent = `Warning: ${check.reason}`;
        warnEl.hidden = false;
      }
    } else if (check.chipFamily && check.chipFamily !== board.chip) {
      if (warnEl) {
        warnEl.textContent = `Warning: This UF2 targets ${check.chipFamily}, but "${board.name}" uses ${board.chip}.`;
        warnEl.hidden = false;
      }
    }
  }
}

function updateBoardUI() {
  const board = BOARDS[selectedBoardId];
  const isDfu = board.mode === 'dfu';
  const isFirefox = /Firefox\//i.test(navigator.userAgent);
  const hasDirPicker = typeof window.showDirectoryPicker === 'function';
  const hasSerial = 'serial' in navigator && !isFirefox;
  const hasUsb = 'usb' in navigator && !isFirefox;

  document.querySelectorAll('.board-card').forEach((btn) => {
    const active = btn.dataset.board === selectedBoardId;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  const otherBoardPill = document.getElementById('opentnc-other-board-pill');
  if (otherBoardPill) {
    if (selectedBoardId !== 'na6d') {
      otherBoardPill.textContent = `Selected: ${board.name}`;
      otherBoardPill.hidden = false;
    } else {
      otherBoardPill.hidden = true;
    }
  }

  const uf2Boot = document.getElementById('uf2-bootloader-section');
  const uf2BootGuide = document.getElementById('uf2-bootloader-guide');
  const bpDfu = document.getElementById('blackpill-dfu-section');
  const bpDfuGuide = document.getElementById('blackpill-dfu-guide');
  const uf2Act = document.getElementById('uf2-actions-section');
  const uf2ActNotes = document.getElementById('uf2-actions-notes');
  const bpAct = document.getElementById('blackpill-actions-section');
  const flashWarn = document.getElementById('opentnc-flash-browser-warning');
  const dfuWarn = document.getElementById('opentnc-dfu-browser-warning');
  const stepWrite = document.getElementById('opentnc-step-write');

  if (uf2Boot) uf2Boot.hidden = isDfu;
  if (uf2BootGuide) uf2BootGuide.hidden = isDfu;
  if (bpDfu) bpDfu.hidden = !isDfu;
  if (bpDfuGuide) bpDfuGuide.hidden = !isDfu;
  if (uf2Act) uf2Act.hidden = isDfu;
  if (uf2ActNotes) uf2ActNotes.hidden = isDfu;
  if (bpAct) bpAct.hidden = !isDfu;
  if (flashWarn) flashWarn.hidden = isDfu || (hasSerial && hasDirPicker);
  if (dfuWarn) dfuWarn.hidden = !isDfu || hasUsb;

  if (!isDfu && blackpillDfuDevice) {
    resetBlackpillState(true);
    setStatusPill('Ready', 'ready');
  }
  if (stepWrite) {
    stepWrite.classList.toggle('inactive', isDfu && !blackpillDfuDevice);
  }

  // Web Serial availability
  const serialRow = document.getElementById('serial-reboot-row');
  const serialGuide = document.getElementById('serial-guide-item');
  if (serialRow) serialRow.hidden = !hasSerial;
  if (serialGuide) serialGuide.hidden = !hasSerial;

  // UF2 Drive Picker vs Download fallback
  const pickerCol = document.getElementById('uf2-picker-col');
  const fallbackNote = document.getElementById('uf2-fallback-note');
  const downloadBtn = document.getElementById('btn-download-uf2');
  if (pickerCol) pickerCol.hidden = !hasDirPicker;
  if (fallbackNote) fallbackNote.hidden = hasDirPicker;
  if (downloadBtn) {
    downloadBtn.className = hasDirPicker ? 'btn btn-secondary' : 'btn btn-accent';
  }

  // Update file input accept & release notes label
  const fileInput = document.getElementById('opentnc-file-input');
  const fileInfo = document.getElementById('opentnc-file-info');
  if (fileInput) fileInput.accept = isDfu ? '.dfu,.bin' : '.uf2';
  if (fileInfo && !customFirmwareFile) {
    fileInfo.textContent = isDfu
      ? 'Drag & drop your .dfu or .bin firmware file or click to browse'
      : 'Drag & drop your .uf2 firmware file or click to browse';
  }

  const labelEl = document.getElementById('selected-build-label');
  if (labelEl) labelEl.textContent = getSelectedFirmwareFilename();

  const fwSelect = document.getElementById('opentnc-firmware-select');
  const releaseNotesEl = document.getElementById('opentnc-release-notes');
  if (fwSelect && releaseNotesEl) {
    const release = openTncReleases[fwSelect.value];
    if (release) {
      const verEl = releaseNotesEl.querySelector('.release-notes-version');
      const dateEl = releaseNotesEl.querySelector('.release-notes-date');
      const linkEl = releaseNotesEl.querySelector('.release-notes-list a');
      if (verEl) verEl.textContent = release.tag || release.version;
      if (dateEl) dateEl.textContent = release.date || release.isoDate || '';
      if (linkEl && release.releaseUrl) linkEl.href = release.releaseUrl;
      const existingMeta = releaseNotesEl.querySelector('.release-notes-meta');
      if (existingMeta) existingMeta.remove();
      const boardMeta = release.boardMeta?.[selectedBoardId];
      if (boardMeta && typeof renderReleaseMetaHtml === 'function') {
        const metaHtml = renderReleaseMetaHtml(boardMeta.sha256, boardMeta.size);
        if (metaHtml) releaseNotesEl.insertAdjacentHTML('beforeend', metaHtml);
      }
      releaseNotesEl.hidden = false;
    } else if (fwSelect.value === 'custom') {
      releaseNotesEl.hidden = true;
    }
  }
  renderInstalledVersionInfo();
}

function parseVersionParts(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+(?:\.\d+)*)(?:-(.+))?$/);
  if (!match) return null;
  return {
    nums: match[1].split('.').map((n) => parseInt(n, 10)),
    pre: match[2] || null,
  };
}

function compareOpenTncVersions(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const na = pa.nums[i] || 0;
    const nb = pb.nums[i] || 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && pb.pre) {
    return pa.pre.localeCompare(pb.pre);
  }
  return 0;
}

function renderInstalledVersionInfo() {
  const infoBox = document.getElementById('opentnc-installed-version-info');
  if (!infoBox) return;

  const sharedClient =
    typeof getSharedOpenTncClient === 'function' ? getSharedOpenTncClient() : null;
  const info = detectedFlashVersionInfo || sharedClient?.deviceVersionInfo || null;
  const formatted = OpenTncSerialClient.formatVersion(info);
  if (!formatted) {
    infoBox.hidden = true;
    infoBox.textContent = '';
    return;
  }

  let suffix = '';
  const fwSelect = document.getElementById('opentnc-firmware-select');
  const release = fwSelect && fwSelect.value !== 'custom' ? openTncReleases[fwSelect.value] : null;
  if (release) {
    const targetVer = release.tag || release.version;
    const cmp = compareOpenTncVersions(info.version, release.version || targetVer);
    if (cmp === 0) {
      suffix = ` — matches selected ${targetVer} (up to date)`;
    } else if (cmp === -1) {
      suffix = ` — update available (${targetVer} selected)`;
    } else if (cmp === 1) {
      suffix = ` — newer than selected ${targetVer}`;
    }
  }

  infoBox.textContent = `Installed OpenTNC firmware: ${formatted}${suffix}`;
  infoBox.hidden = false;
}

async function checkInstalledOpenTncVersion() {
  if (isBusy) return;
  hideAlert();
  if (!('serial' in navigator)) {
    showAlert('error', 'Web Serial is not supported in this browser.');
    return;
  }

  const sharedClient =
    typeof getSharedOpenTncClient === 'function' ? getSharedOpenTncClient() : null;
  if (sharedClient?.isConnected && sharedClient.activeSession === 'idle') {
    try {
      setBusy(true);
      if (!sharedClient.versionChecked) {
        await sharedClient.detectVersion();
      }
      const versionInfo = sharedClient.deviceVersionInfo;
      if (versionInfo) {
        detectedFlashVersionInfo = versionInfo;
        renderInstalledVersionInfo();
        showAlert(
          'success',
          `Detected installed OpenTNC firmware: ${OpenTncSerialClient.formatVersion(versionInfo)}.`
        );
      } else {
        showAlert(
          'info',
          'Connected OpenTNC did not report a firmware version (VERSION command requires v8.4 or newer).'
        );
      }
    } catch (err) {
      showAlert('error', err.message || String(err));
    } finally {
      setBusy(false);
    }
    return;
  }

  const client = new OpenTncSerialClient();
  try {
    setBusy(true);
    await client.connect();
    setStatusPill('Checking...', 'ready');
    setProgress(30, 'Connecting to OpenTNC...');

    await client.enterCommandMode(() => {
      setProgress(55, 'Waiting for OpenTNC command prompt...');
    });

    setProgress(80, 'Querying firmware version...');
    const versionInfo = await client.detectVersion();
    setProgress(100, 'Version check complete.');

    if (versionInfo) {
      detectedFlashVersionInfo = versionInfo;
      renderInstalledVersionInfo();
      showAlert(
        'success',
        `Detected installed OpenTNC firmware: ${OpenTncSerialClient.formatVersion(versionInfo)}. Review Step 2 and click "Reboot OpenTNC into Update Mode (USB Serial)" when ready to update.`
      );
      trackPostHog('opentnc_serial_version_check', {
        board: selectedBoardId,
        firmware_version: versionInfo.version,
      });
    } else {
      showAlert(
        'info',
        'Connected OpenTNC did not report a firmware version (VERSION command requires v8.4 or newer).'
      );
      trackPostHog('opentnc_serial_version_check', {
        board: selectedBoardId,
        firmware_version: 'unsupported',
      });
    }
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      showAlert(
        'warning',
        'No serial port selected. Check your USB data cable and close any other serial/APRS apps.'
      );
    } else {
      trackException(err, {
        module: 'opentnc',
        action: 'serial_version_check',
        board: selectedBoardId,
      });
      showAlert('error', err.message || String(err));
    }
  } finally {
    await client.disconnect();
    setStatusPill('Ready', 'ready');
    setBusy(false);
  }
}

async function rebootOpenTncIntoBootloader() {
  if (isBusy) return;
  hideAlert();
  if (!('serial' in navigator)) {
    showAlert('error', 'Web Serial is not supported in this browser.');
    return;
  }

  // If the configurator tab currently holds an open serial connection, confirm unsaved changes & disconnect
  if (typeof window.hasOpenTncUnsavedChanges === 'function' && window.hasOpenTncUnsavedChanges()) {
    const confirmed = confirm(
      'You have unsaved OpenTNC configuration changes. Reboot into Update Mode and discard your unsaved changes?'
    );
    if (!confirmed) return;
  }
  if (typeof window.stopOpenTncTestSession === 'function') {
    await window.stopOpenTncTestSession();
  }
  if (typeof window.disconnectOpenTncConfig === 'function') {
    await window.disconnectOpenTncConfig();
  }

  const client = new OpenTncSerialClient();

  try {
    setBusy(true);
    await client.connect();

    setStatusPill('Rebooting...', 'ready');
    setProgress(20, 'Connecting to OpenTNC...');

    await client.enterCommandMode(() => {
      setProgress(35, 'Waiting for OpenTNC command prompt...');
    });

    const versionInfo = await client.detectVersion();
    if (versionInfo) {
      detectedFlashVersionInfo = versionInfo;
      renderInstalledVersionInfo();
    }

    // Enter expert mode (required for bootloader command)
    setProgress(60, 'Preparing bootloader transition...');
    await client.sendCommand('mode expert', { timeoutMs: 2000 });

    // Trigger bootloader (plugh!)
    setProgress(85, 'Rebooting OpenTNC into bootloader mode...');
    await client.sendCommand('plugh!', {
      waitFor: 'Returning to the wellhouse.',
      timeoutMs: 2000,
    });

    setProgress(100, 'OpenTNC is rebooting into bootloader mode!');
    setStatusPill('Update Mode', 'connected');
    const versionSuffix = versionInfo ? ` (${OpenTncSerialClient.formatVersion(versionInfo)})` : '';
    showAlert(
      'success',
      `OpenTNC${versionSuffix} is rebooting into bootloader mode. Wait 1–2 seconds for the RPI-RP2 / RP2350 drive to appear, then review Step 2 (if using custom firmware) and click "Select RPI-RP2 / RP2350 Drive & Flash" in Step 3.`
    );
    trackPostHog('opentnc_serial_bootloader_success', {
      board: selectedBoardId,
      firmware_version: versionInfo?.version || 'unknown',
    });
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      showAlert(
        'warning',
        `No serial port selected. ${getOsConnectionHint('serial')} Or use the BOOT / BOOTSEL button below.`
      );
      setStatusPill('Ready', 'ready');
    } else if (err?.name === 'SecurityError' || err?.name === 'NetworkError') {
      openOsTroubleshoot('opentnc-troubleshoot-details');
      trackException(err, {
        module: 'opentnc',
        action: 'serial_bootloader',
        board: selectedBoardId,
      });
      showAlert('error', `${err.message || String(err)} ${getOsConnectionHint('serial')}`);
      setStatusPill('Ready', 'ready');
    } else {
      trackException(err, {
        module: 'opentnc',
        action: 'serial_bootloader',
        board: selectedBoardId,
      });
      showAlert('error', err.message || String(err));
      setStatusPill('Ready', 'ready');
    }
  } finally {
    await client.disconnect();
    setBusy(false);
  }
}

async function getFirmwareBuffer() {
  if (customFirmwareFile) {
    return await customFirmwareFile.arrayBuffer();
  }
  const url = getSelectedFirmwareUrl();
  if (!url) throw new Error('No firmware selected.');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load firmware (${res.status}).`);
  return await res.arrayBuffer();
}

async function flashUf2ViaDrivePicker() {
  if (isBusy) return;
  hideWriteAlert();
  if (typeof window.showDirectoryPicker !== 'function') {
    showWriteAlert(
      'error',
      'Direct drive selection is not supported in this browser. Use Download .uf2 File instead.'
    );
    return;
  }

  const board = BOARDS[selectedBoardId];
  try {
    setBusy(true);
    const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });

    // Verify INFO_UF2.TXT
    let infoFileHandle;
    try {
      infoFileHandle = await dirHandle.getFileHandle('INFO_UF2.TXT');
    } catch {
      throw new Error(
        'INFO_UF2.TXT not found in the selected folder. Please select the RPI-RP2 or RP2350 USB drive.'
      );
    }

    const infoFile = await infoFileHandle.getFile();
    const infoText = await infoFile.text();
    const parsedInfo = parseInfoUf2(infoText);

    const driveInfoBox = document.getElementById('uf2-drive-info');
    if (driveInfoBox) {
      driveInfoBox.textContent = `Connected Bootloader Drive:\n${parsedInfo.raw}`;
      driveInfoBox.style.display = 'block';
    }

    if (parsedInfo.detectedChip && parsedInfo.detectedChip !== board.chip && !customFirmwareFile) {
      throw new Error(
        `Chip mismatch: Connected drive is ${parsedInfo.detectedChip}, but "${board.name}" (${board.chip}) is selected. Switch the board in Step 1.`
      );
    }

    setProgress(25, 'Loading firmware image...');
    const buffer = await getFirmwareBuffer();
    const uf2Check = inspectUf2Buffer(buffer);
    if (!uf2Check.valid) {
      throw new Error(`Invalid UF2 firmware: ${uf2Check.reason}`);
    }
    if (
      parsedInfo.detectedChip &&
      uf2Check.chipFamily &&
      parsedInfo.detectedChip !== uf2Check.chipFamily
    ) {
      throw new Error(
        `Firmware mismatch: The UF2 file is for ${uf2Check.chipFamily}, but the connected drive is ${parsedInfo.detectedChip}.`
      );
    }

    setProgress(60, `Writing ${getSelectedFirmwareFilename()} to drive...`);
    const outHandle = await dirHandle.getFileHandle('firmware.uf2', { create: true });
    const writable = await outHandle.createWritable();
    let writeFinished = false;
    try {
      await writable.write(buffer);
      writeFinished = true;
      await writable.close();
    } catch (writeErr) {
      // RP2040 / RP2350 UF2 bootloaders immediately unmount the USB drive and reboot
      // as soon as the final block is flushed during close(), causing NotFoundError.
      const isExpectedRebootDisconnect =
        writeFinished &&
        (writeErr?.name === 'NotFoundError' || /could not be found/i.test(writeErr?.message || ''));
      if (!isExpectedRebootDisconnect) {
        await writable.abort().catch(() => {});
        throw writeErr;
      }
    }

    detectedFlashVersionInfo = null;
    renderInstalledVersionInfo();
    setProgress(100, 'Flash complete! OpenTNC is rebooting.');
    setStatusPill('Flashed', 'connected');
    showWriteAlert(
      'success',
      'Firmware written successfully! Your OpenTNC is rebooting into the new firmware (the USB drive will disconnect automatically).'
    );
    trackPostHog('opentnc_uf2_flash_success', {
      board: selectedBoardId,
      chip: parsedInfo.detectedChip || board.chip,
      custom: Boolean(customFirmwareFile),
    });
    trackGA('opentnc_flash_success', { board: selectedBoardId, method: 'uf2_drive' });
  } catch (err) {
    if (err?.name === 'AbortError') return;
    trackException(err, { module: 'opentnc', action: 'uf2_flash', board: selectedBoardId });
    showWriteAlert('error', err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function downloadUf2Fallback() {
  if (isBusy) return;
  hideWriteAlert();
  try {
    setBusy(true);
    const buffer = await getFirmwareBuffer();
    const blob = new Blob([buffer], { type: 'application/octet-stream' });
    saveAs(blob, getSelectedFirmwareFilename());
    showWriteAlert(
      'info',
      `Downloaded ${getSelectedFirmwareFilename()}. Drag and drop it onto your RPI-RP2 or RP2350 drive.`
    );
    trackPostHog('opentnc_uf2_download', { board: selectedBoardId });
  } catch (err) {
    trackException(err, { module: 'opentnc', action: 'uf2_download', board: selectedBoardId });
    showWriteAlert('error', err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function connectBlackpillDfu() {
  if (isBusy) return;
  hideAlert();
  if (!('usb' in navigator)) {
    showAlert('error', 'WebUSB is not supported in this browser.');
    return;
  }
  try {
    setBusy(true);
    const usbDevice = await navigator.usb.requestDevice({
      filters: [{ vendorId: 0x0483 }],
    });
    const interfaces = dfu.findDeviceDfuInterfaces(usbDevice);
    if (!interfaces || interfaces.length === 0) {
      throw new Error('No DFU interfaces found on the selected USB device.');
    }

    if (blackpillDfuDevice) {
      resetBlackpillState(true);
    }

    const settings = interfaces[0];
    let isDfuSe =
      settings.alternate.interfaceProtocol === 0x02 ||
      Boolean(settings.alternate.interfaceName?.includes('@'));

    let candidateDevice = isDfuSe
      ? new dfuse.Device(usbDevice, settings)
      : new dfu.Device(usbDevice, settings);

    const timeoutMsg =
      detectOS() === 'windows'
        ? 'Timed out opening BlackPill DFU device. On Windows, install the WinUSB driver for STM32 BOOTLOADER using Zadig (https://zadig.akeo.ie/).'
        : `Timed out opening BlackPill DFU device. ${getOsConnectionHint('dfu')}`;

    const openWithTimeout = (dev) =>
      Promise.race([
        dev.open(),
        new Promise((_, reject) => setTimeout(() => reject(new Error(timeoutMsg)), 2500)),
      ]);

    await openWithTimeout(candidateDevice);

    // Check DFU functional descriptor if available
    try {
      const desc = await candidateDevice.readConfigurationDescriptor(0);
      const parsed = dfu.parseConfigurationDescriptor(desc);
      const dfuDesc = parsed?.descriptors?.find((d) => d.bDescriptorType === 0x21);
      if (dfuDesc) {
        if (dfuDesc.wTransferSize) {
          blackpillXferSize = dfuDesc.wTransferSize;
        }
        if (dfuDesc.bcdDFUVersion === 0x011a && !(candidateDevice instanceof dfuse.Device)) {
          await candidateDevice.close();
          candidateDevice = new dfuse.Device(usbDevice, settings);
          await candidateDevice.open();
        }
      }
    } catch {
      // Fallback to default 1024-byte transfer size
    }

    blackpillDfuDevice = candidateDevice;

    const infoBox = document.getElementById('blackpill-device-info');
    if (infoBox) {
      infoBox.textContent = `Connected: ${usbDevice.productName || 'STM32 DFU'}\nInterface: ${settings.alternate.interfaceName || 'DFU'}`;
      infoBox.style.display = 'block';
    }
    setStatusPill('DFU Connected', 'connected');
    const stepWrite = document.getElementById('opentnc-step-write');
    if (stepWrite) stepWrite.classList.remove('inactive');
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      showAlert(
        'warning',
        `No DFU device selected. Ensure the BlackPill is in Update Mode (BOOT0 + NRST). ${getOsConnectionHint('dfu')}`
      );
      return;
    }
    if (
      err?.name === 'SecurityError' ||
      err?.name === 'NetworkError' ||
      /Timed out opening BlackPill DFU/i.test(err?.message || '')
    ) {
      openOsTroubleshoot('opentnc-troubleshoot-details');
    }
    trackException(err, { module: 'opentnc', action: 'blackpill_connect' });
    showAlert('error', err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function flashBlackpillDfu() {
  if (isBusy || !blackpillDfuDevice) return;
  hideWriteAlert();
  try {
    setBusy(true);
    const status = await blackpillDfuDevice.getStatus();
    if (status.state === dfu.dfuERROR) {
      await blackpillDfuDevice.clearStatus();
    }

    const buffer = await getFirmwareBuffer();
    const segments = parseDfuSeBuffer(buffer);
    blackpillDfuDevice.logProgress = (done, total) => {
      if (total > 0) {
        const pct = Math.min(100, Math.round((done / total) * 100));
        setProgress(pct, `Writing BlackPill DFU (${pct}%)...`);
      }
    };

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const isLast = i === segments.length - 1;
      if ('startAddress' in blackpillDfuDevice) {
        blackpillDfuDevice.startAddress = seg.address;
      }
      await blackpillDfuDevice.do_download(blackpillXferSize, seg.data, true, !isLast);
    }

    setProgress(100, 'BlackPill flash complete!');
    showWriteAlert(
      'success',
      'BlackPill firmware written successfully! The device has been reset into the new firmware.'
    );
    resetBlackpillState(false);
    setStatusPill('Ready', 'ready');
    const stepWrite = document.getElementById('opentnc-step-write');
    if (stepWrite) stepWrite.classList.add('inactive');
    trackPostHog('opentnc_blackpill_flash_success');
    trackGA('opentnc_flash_success', { board: 'blackpill', method: 'dfu' });
  } catch (err) {
    trackException(err, { module: 'opentnc', action: 'blackpill_flash' });
    showWriteAlert('error', err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function leaveBlackpillDfu() {
  if (isBusy || !blackpillDfuDevice) return;
  hideWriteAlert();
  try {
    setBusy(true);
    const status = await blackpillDfuDevice.getStatus();
    if (status.state === dfu.dfuERROR) {
      await blackpillDfuDevice.clearStatus();
    }

    if (blackpillDfuDevice instanceof dfuse.Device) {
      const startAddress =
        !isNaN(blackpillDfuDevice.startAddress) && blackpillDfuDevice.startAddress
          ? blackpillDfuDevice.startAddress
          : 0x08000000;
      await blackpillDfuDevice.dfuseCommand(dfuse.SET_ADDRESS, startAddress, 4);
      await blackpillDfuDevice.download(new ArrayBuffer(0), 0);
      try {
        await blackpillDfuDevice.poll_until((state) => state === dfu.dfuMANIFEST);
      } catch {
        // Expected on reboot
      }
    } else {
      await blackpillDfuDevice.download(new ArrayBuffer(0), 0);
      try {
        await blackpillDfuDevice.poll_until(
          (state) => state === dfu.dfuMANIFEST || state === dfu.dfuMANIFEST_WAIT_RESET
        );
      } catch {
        // Expected on reboot
      }
    }

    try {
      await blackpillDfuDevice.device_.reset();
    } catch {
      // Expected on USB reset
    }

    resetBlackpillState(false);
    setStatusPill('Ready', 'ready');
    const stepWrite = document.getElementById('opentnc-step-write');
    if (stepWrite) stepWrite.classList.add('inactive');
    showWriteAlert('info', 'Exited Update Mode. Your BlackPill is rebooting.');
  } catch (err) {
    trackException(err, { module: 'opentnc', action: 'blackpill_leave_dfu' });
    showWriteAlert('error', err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function handleCustomFile(file) {
  if (!file) return;
  customFirmwareFile = file;
  await revalidateCustomFile();
  updateBoardUI();
}

function loadOpenTncManifest() {
  const fwSelect = document.getElementById('opentnc-firmware-select');
  const manifestEl = document.getElementById('opentnc-manifest');
  if (!fwSelect || !manifestEl) return;

  try {
    const entries = JSON.parse(manifestEl.textContent || '[]');
    if (!Array.isArray(entries) || entries.length === 0) return;

    // Reset board file maps before populating from manifest
    Object.values(BOARDS).forEach((board) => {
      board.files = {};
    });

    const nextReleases = {};
    let recommendedVersion = entries[0].version;

    for (const entry of entries) {
      if (entry.recommended) {
        recommendedVersion = entry.version;
      }

      nextReleases[entry.version] = entry;

      if (entry.boards && typeof entry.boards === 'object') {
        for (const [boardId, filePath] of Object.entries(entry.boards)) {
          if (BOARDS[boardId]) {
            BOARDS[boardId].files[entry.version] = filePath;
          }
        }
      }
    }

    openTncReleases = nextReleases;
    fwSelect.value = recommendedVersion;
    fwSelect.dataset.defaultVersion = recommendedVersion;
  } catch (err) {
    console.warn('Failed to parse embedded OpenTNC manifest:', err);
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  initOsTabs();
  attachCopyButtons();

  const getOpenTncDiagnosticReport = () => {
    const board = BOARDS[selectedBoardId];
    const fwVal = document.getElementById('opentnc-firmware-select')?.value || 'N/A';
    const cfgDiag = window.getOpenTncConfigDiagnostics?.() || {};
    const testDiag = window.getOpenTncTestDiagnostics?.() || {};
    const detectedVer = detectedFlashVersionInfo?.raw || cfgDiag.firmwareVersion || 'Not detected';

    return buildDiagnosticReport({
      title: 'NA6D OpenTNC Diagnostic Report',
      sections: [
        {
          heading: 'Hardware & Firmware',
          fields: [
            [
              'Selected Board',
              board ? `${board.name} (${board.chip}, ${board.mode})` : selectedBoardId,
            ],
            ['Selected Firmware', fwVal],
            ['Detected Firmware', detectedVer],
            ['Serial Connected', String(Boolean(cfgDiag.connected))],
            ['Callsign (Test Tab)', testDiag.mycall || 'N/A'],
            ['G3RUH Supported', String(Boolean(testDiag.g3ruhSupported))],
          ],
        },
        {
          heading: 'OpenTNC Display Output',
          code: cfgDiag.lastDisplayOutput || '(not loaded — connect on Configure OpenTNC tab)',
        },
        {
          heading: 'RX / FX.25 Packet Stats',
          code: testDiag.statsText || '(none)',
        },
        {
          heading: 'Recent Serial Console Output',
          code: testDiag.consoleTail || '(none)',
        },
      ],
    });
  };

  attachDiagnosticCopyButton(
    document.getElementById('btn-cfg-copy-diag'),
    getOpenTncDiagnosticReport,
    { deviceType: 'opentnc_config' }
  );
  attachDiagnosticCopyButton(
    document.getElementById('btn-opentnc-copy-diag'),
    getOpenTncDiagnosticReport,
    { deviceType: 'opentnc_test' }
  );
  // Tab switching
  const tabButtons = document.querySelectorAll('.tab-nav .tab-btn');
  const tabPanels = document.querySelectorAll('.layout-grid .panel');
  const activateTab = (tabId) => {
    const activePanelId = document.querySelector('.layout-grid .panel.active')?.id;
    if (
      activePanelId &&
      activePanelId !== tabId &&
      (activePanelId === 'opentnc-calibrate-panel' || activePanelId === 'opentnc-test-panel') &&
      typeof window.stopOpenTncTestSession === 'function'
    ) {
      window.stopOpenTncTestSession();
    }
    tabButtons.forEach((btn) => {
      const isMatch = btn.dataset.tab === tabId;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
      btn.setAttribute('tabindex', isMatch ? '0' : '-1');
    });
    tabPanels.forEach((panel) => {
      panel.classList.toggle('active', panel.id === tabId);
    });
    const grid = document.querySelector('.layout-grid');
    if (grid) {
      grid.classList.toggle('layout-wide', tabId === 'opentnc-test-panel');
    }
  };
  tabButtons.forEach((btn, index) => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;
      activateTab(tabId);
      let newHash = '#flash';
      if (tabId === 'opentnc-config-panel') {
        newHash = '#config';
      } else if (tabId === 'opentnc-calibrate-panel') {
        newHash = '#calibrate';
      } else if (tabId === 'opentnc-test-panel') {
        newHash = '#test';
      }
      if (window.location.hash !== newHash) {
        history.replaceState(null, null, newHash);
      }
      trackPostHog('opentnc_tab_switch', { tab: tabId });
    });

    btn.addEventListener('keydown', (e) => {
      let nextIndex = null;
      if (e.key === 'ArrowRight') {
        nextIndex = (index + 1) % tabButtons.length;
      } else if (e.key === 'ArrowLeft') {
        nextIndex = (index - 1 + tabButtons.length) % tabButtons.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabButtons.length - 1;
      }
      if (nextIndex !== null) {
        e.preventDefault();
        tabButtons[nextIndex].focus();
        tabButtons[nextIndex].click();
      }
    });
  });

  // Tooltip click/tap toggle & Escape dismissal
  document.querySelectorAll('.tooltip-icon-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const container = btn.closest('.tooltip-container');
      const wasOpen = container?.classList.contains('tooltip-open');
      document.querySelectorAll('.tooltip-container.tooltip-open').forEach((c) => {
        c.classList.remove('tooltip-open');
      });
      if (container && !wasOpen) {
        container.classList.add('tooltip-open');
      }
    });
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.tooltip-container')) {
      document.querySelectorAll('.tooltip-container.tooltip-open').forEach((c) => {
        c.classList.remove('tooltip-open');
      });
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.tooltip-container.tooltip-open').forEach((c) => {
        c.classList.remove('tooltip-open');
      });
    }
  });

  function handleHashRouting() {
    const hash = window.location.hash;
    if (hash === '#config' || hash === '#opentnc-config-panel' || hash === '#files') {
      activateTab('opentnc-config-panel');
    } else if (hash === '#calibrate' || hash === '#opentnc-calibrate-panel') {
      activateTab('opentnc-calibrate-panel');
      window.refreshOpenTncTestView?.();
    } else if (hash === '#test' || hash === '#opentnc-test-panel') {
      activateTab('opentnc-test-panel');
      window.refreshOpenTncTestView?.();
    } else if (hash === '#flash' || hash === '#opentnc-flash-panel') {
      activateTab('opentnc-flash-panel');
    }
  }
  window.addEventListener('hashchange', handleHashRouting);
  handleHashRouting();

  // Board selection
  document.querySelectorAll('.board-card').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (isBusy) return;
      selectedBoardId = btn.dataset.board;
      await revalidateCustomFile();
      updateBoardUI();
    });
  });

  // WebUSB disconnect cleanup for BlackPill
  if ('usb' in navigator) {
    navigator.usb.addEventListener('disconnect', (event) => {
      if (blackpillDfuDevice && blackpillDfuDevice.device_ === event.device) {
        resetBlackpillState(false);
        setStatusPill('Ready', 'ready');
        const stepWrite = document.getElementById('opentnc-step-write');
        if (stepWrite) stepWrite.classList.add('inactive');
      }
    });
  }

  // Firmware dropdown
  const fwSelect = document.getElementById('opentnc-firmware-select');
  const dropZone = document.getElementById('opentnc-drop-zone');
  const fileInput = document.getElementById('opentnc-file-input');

  if (fwSelect) {
    fwSelect.addEventListener('change', () => {
      const isCustom = fwSelect.value === 'custom';
      if (dropZone) dropZone.hidden = !isCustom;
      if (!isCustom) {
        customFirmwareFile = null;
        const warnEl = document.getElementById('uf2-validation-warning');
        if (warnEl) warnEl.hidden = true;
      }
      updateBoardUI();
    });
  }

  if (dropZone && fileInput) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      if (e.dataTransfer.files[0]) handleCustomFile(e.dataTransfer.files[0]);
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.files[0]) handleCustomFile(fileInput.files[0]);
    });
  }

  document
    .getElementById('btn-serial-bootloader')
    ?.addEventListener('click', rebootOpenTncIntoBootloader);
  document
    .getElementById('btn-serial-check-version')
    ?.addEventListener('click', checkInstalledOpenTncVersion);
  document
    .getElementById('tab-opentnc-flash')
    ?.addEventListener('click', renderInstalledVersionInfo);
  document.getElementById('btn-flash-uf2-drive')?.addEventListener('click', flashUf2ViaDrivePicker);
  document.getElementById('btn-download-uf2')?.addEventListener('click', downloadUf2Fallback);
  document.getElementById('btn-connect-blackpill')?.addEventListener('click', connectBlackpillDfu);
  document.getElementById('btn-flash-blackpill')?.addEventListener('click', flashBlackpillDfu);
  document.getElementById('btn-leave-blackpill-dfu')?.addEventListener('click', leaveBlackpillDfu);

  function applyFlashUrlParameters() {
    if (!window.location.search) return;
    const params = new URLSearchParams(window.location.search);

    const boardParam = params.get('board');
    if (boardParam && BOARDS[boardParam]) {
      selectedBoardId = boardParam;
      if (boardParam !== 'na6d') {
        const otherBoards = document.getElementById('opentnc-other-boards');
        if (otherBoards) otherBoards.open = true;
      }
    }

    const fwParam = params.get('fw');
    if (fwParam && fwSelect) {
      for (const option of fwSelect.options) {
        if (
          option.value !== 'custom' &&
          (option.value === fwParam ||
            option.value.includes(fwParam) ||
            option.text.includes(fwParam))
        ) {
          fwSelect.value = option.value;
          if (dropZone) dropZone.hidden = true;
          customFirmwareFile = null;
          break;
        }
      }
    }
  }

  loadOpenTncManifest();
  applyFlashUrlParameters();
  updateBoardUI();
});
