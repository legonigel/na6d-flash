// AIOC Configuration & Flashing App
// Core logic utilizing WebHID for configuration and WebUSB for DFU flashing
/* global renderReleaseMetaHtml, buildDiagnosticReport, attachDiagnosticCopyButton */

class HidDeviceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HidDeviceError';
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

// Constants matching AIOC hardware
const AIOC_USB_VID = 0x1209;
const AIOC_USB_PID = 0x7388;
const CM108_USB_VID = 0x0d8c;
const STM32_DFU_VID = 0x0483;
const STM32_DFU_PID = 0xdf11;

function isSupportedAiocUsbId(vendorId, productId) {
  return (vendorId === AIOC_USB_VID && productId === AIOC_USB_PID) || vendorId === CM108_USB_VID;
}

function hasHidFeatureReports(device) {
  return Boolean(
    device.collections &&
    device.collections.some((c) => c.featureReports && c.featureReports.length > 0)
  );
}

const Register = {
  MAGIC: 0x00,
  USBID: 0x08,
  AIOC_IOMUX0: 0x24,
  AIOC_IOMUX1: 0x25,
  CM108_IOMUX0: 0x44,
  CM108_IOMUX1: 0x45,
  CM108_IOMUX2: 0x46,
  CM108_IOMUX3: 0x47,
  SERIAL_CTRL: 0x60,
  SERIAL_IOMUX0: 0x64,
  SERIAL_IOMUX1: 0x65,
  SERIAL_IOMUX2: 0x66,
  SERIAL_IOMUX3: 0x67,
  AUDIO_RX: 0x72,
  AUDIO_TX: 0x78,
  VPTT_LVLCTRL: 0x82,
  VPTT_TIMCTRL: 0x84,
  VCOS_LVLCTRL: 0x92,
  VCOS_TIMCTRL: 0x94,
  FOXHUNT_CTRL: 0xa0,
  FOXHUNT_MSG0: 0xa2,
  FOXHUNT_MSG1: 0xa3,
  FOXHUNT_MSG2: 0xa4,
  FOXHUNT_MSG3: 0xa5,
};

const Command = {
  NONE: 0x00,
  WRITESTROBE: 0x01,
  DEFAULTS: 0x10,
  REBOOT: 0x20,
  RECALL: 0x40,
  STORE: 0x80,
};

const PTTSource = {
  NONE: 0x00000000,
  CM108GPIO1: 0x00000001,
  CM108GPIO2: 0x00000002,
  CM108GPIO3: 0x00000004,
  CM108GPIO4: 0x00000008,
  SERIALDTR: 0x00000100,
  SERIALRTS: 0x00000200,
  SERIALDTRNRTS: 0x00000400,
  SERIALNDTRRTS: 0x00000800,
  VPTT: 0x00001000,
};

const RXGain = {
  RXGAIN1X: 0x00000000,
  RXGAIN2X: 0x00000001,
  RXGAIN4X: 0x00000002,
  RXGAIN8X: 0x00000003,
  RXGAIN16X: 0x00000004,
};

const TXBoost = {
  TXBOOSTOFF: 0x00000000,
  TXBOOSTON: 0x00000100,
};

// Global App State
let hidDevice = null;
let originalDeviceVid = null;
let originalDevicePid = null;
let dfuDevice = null;
let firmwareFile = null;
let dfuManifestationTolerant = true;
let dfuTransferSize = 1024;
let expectingDisconnect = false;
let deviceDisconnectedDuringFlash = false;
let currentModule = 'dfu'; // Tracks the active layout tab ("hid" or "dfu")

// Settings state status variables
let appliedSettings = null;
let aiocSectionTracker = null;
let aiocStickyBar = null;
let matchStatus = { state: null, msg: '' };
let currentFlashPhase = '';
let progressHideTimeout = null;
let defaultFirmwareFile = '';

const CUSTOM_RELEASE_NOTES = {
  version: 'Custom Firmware',
  date: 'Local Upload',
  highlights: [
    'Use this option to flash a locally compiled firmware binary file (.bin).',
    'Please ensure it is compatible with your AIOC hardware revision.',
  ],
};
let firmwareReleaseNotesMap = { custom: CUSTOM_RELEASE_NOTES };

function normalizeHex(str) {
  if (!str) return '';
  str = str.trim().toLowerCase();
  if (str.startsWith('0x')) return str;
  return '0x' + str;
}

const AIOC_FACTORY_DEFAULTS = {
  ptt1: 0x404,
  ptt2: 0x8,
  audioRxGain: 0,
  audioTxBoost: false,
  vcosLevel: 256,
  vcosTimeout: 3200,
  vpttLevel: 16,
  vpttTimeout: 320,
  foxVolume: 32768,
  foxWpm: 20,
  foxInterval: 0,
  foxMessage: '',
  usbVid: '0x1209',
  usbPid: '0x7388',
};

const AIOC_CONFIG_URL_KEYS = [
  'preset',
  'ptt1',
  'ptt2',
  'rxGain',
  'txBoost',
  'vcosLvl',
  'vcosTim',
  'vpttLvl',
  'vpttTim',
  'foxVol',
  'foxWpm',
  'foxInt',
  'foxMsg',
  'vid',
  'pid',
];

let hasOfflineEdits = false;

function hasAiocConfigUrlParameters() {
  if (!window.location.search) return false;
  const params = new URLSearchParams(window.location.search);
  return AIOC_CONFIG_URL_KEYS.some((key) => params.has(key));
}

function applyUISettings(s) {
  updatePTTCheckboxes('ptt1', s.ptt1);
  updatePTTCheckboxes('ptt2', s.ptt2);
  document.querySelector('#audio-rx-gain').value = s.audioRxGain;
  document.querySelector('#audio-tx-boost').checked = Boolean(s.audioTxBoost);
  document.querySelector('#vcos-level').value = s.vcosLevel;
  document.querySelector('#vcos-timeout').value = s.vcosTimeout;
  document.querySelector('#vptt-level').value = s.vpttLevel;
  document.querySelector('#vptt-timeout').value = s.vpttTimeout;
  document.querySelector('#fox-volume').value = s.foxVolume;
  document.querySelector('#fox-wpm').value = s.foxWpm;
  document.querySelector('#fox-interval').value = s.foxInterval;
  document.querySelector('#fox-message').value = s.foxMessage || '';
  document.querySelector('#usb-vid').value = s.usbVid || '0x1209';
  document.querySelector('#usb-pid').value = s.usbPid || '0x7388';
}

function applyUrlParameters() {
  const params = new URLSearchParams(window.location.search);

  // 1. Preset
  const preset = params.get('preset');
  if (preset) {
    const presetBtn = document.getElementById(`preset-${preset}`);
    if (presetBtn) {
      const wasDisabled = presetBtn.disabled;
      presetBtn.disabled = false;
      presetBtn.click();
      presetBtn.disabled = wasDisabled;
    }
  }

  // 2. Firmware select
  const fw = params.get('fw');
  if (fw) {
    const fwSelect = document.querySelector('#firmware-select');
    if (fwSelect) {
      for (let option of fwSelect.options) {
        if (option.value === fw || option.value.includes(fw) || option.text.includes(fw)) {
          fwSelect.value = option.value;
          fwSelect.dispatchEvent(new Event('change'));
          break;
        }
      }
    }
  }

  // 3. Individual overrides
  const ptt1Str = params.get('ptt1');
  if (ptt1Str) {
    const ptt1Val = parseInt(ptt1Str, ptt1Str.toLowerCase().startsWith('0x') ? 16 : 10);
    if (!isNaN(ptt1Val)) {
      updatePTTCheckboxes('ptt1', ptt1Val);
    }
  }

  const ptt2Str = params.get('ptt2');
  if (ptt2Str) {
    const ptt2Val = parseInt(ptt2Str, ptt2Str.toLowerCase().startsWith('0x') ? 16 : 10);
    if (!isNaN(ptt2Val)) {
      updatePTTCheckboxes('ptt2', ptt2Val);
    }
  }

  const rxGain = params.get('rxGain');
  if (rxGain !== null) {
    const rxGainVal = parseInt(rxGain, 10);
    if (!isNaN(rxGainVal)) {
      const el = document.querySelector('#audio-rx-gain');
      if (el) el.value = rxGainVal;
    }
  }

  const txBoost = params.get('txBoost');
  if (txBoost !== null) {
    const el = document.querySelector('#audio-tx-boost');
    if (el) el.checked = txBoost === 'true' || txBoost === '1';
  }

  const vcosLvl = params.get('vcosLvl');
  if (vcosLvl !== null) {
    const el = document.querySelector('#vcos-level');
    if (el) el.value = vcosLvl;
  }

  const vcosTim = params.get('vcosTim');
  if (vcosTim !== null) {
    const el = document.querySelector('#vcos-timeout');
    if (el) el.value = vcosTim;
  }

  const vpttLvl = params.get('vpttLvl');
  if (vpttLvl !== null) {
    const el = document.querySelector('#vptt-level');
    if (el) el.value = vpttLvl;
  }

  const vpttTim = params.get('vpttTim');
  if (vpttTim !== null) {
    const el = document.querySelector('#vptt-timeout');
    if (el) el.value = vpttTim;
  }

  const foxVol = params.get('foxVol');
  if (foxVol !== null) {
    const el = document.querySelector('#fox-volume');
    if (el) el.value = foxVol;
  }

  const foxWpm = params.get('foxWpm');
  if (foxWpm !== null) {
    const el = document.querySelector('#fox-wpm');
    if (el) el.value = foxWpm;
  }

  const foxInt = params.get('foxInt');
  if (foxInt !== null) {
    const el = document.querySelector('#fox-interval');
    if (el) el.value = foxInt;
  }

  const foxMsg = params.get('foxMsg');
  if (foxMsg !== null) {
    const el = document.querySelector('#fox-message');
    if (el) el.value = foxMsg;
  }

  const vid = params.get('vid');
  if (vid !== null) {
    const el = document.querySelector('#usb-vid');
    if (el) el.value = vid;
  }

  const pid = params.get('pid');
  if (pid !== null) {
    const el = document.querySelector('#usb-pid');
    if (el) el.value = pid;
  }
}

function generateShareableLink() {
  const url = new URL(window.location.origin + window.location.pathname);

  // 1. Active Tab
  const activeTab = currentModule === 'hid' ? 'config' : 'flash';
  url.hash = activeTab;

  // 2. Firmware
  const fwSelect = document.querySelector('#firmware-select');
  if (fwSelect && fwSelect.value && fwSelect.value !== defaultFirmwareFile) {
    url.searchParams.set('fw', fwSelect.value);
  }

  // 3. Preset
  const activePresetBtn = document.querySelector('.btn-preset.active');
  if (activePresetBtn) {
    const presetId = activePresetBtn.id.replace('preset-', '');
    url.searchParams.set('preset', presetId);
    if (activePresetBtn.id !== 'preset-custom') {
      // Since settings match this preset exactly, we don't need individual overrides!
      return url.toString();
    }
  }

  // 4. Custom Configuration (Individual overrides that differ from factory defaults)
  const currentSettings = collectUISettings();
  const defaults = AIOC_FACTORY_DEFAULTS;

  if (currentSettings.ptt1 !== defaults.ptt1) {
    url.searchParams.set('ptt1', '0x' + currentSettings.ptt1.toString(16));
  }
  if (currentSettings.ptt2 !== defaults.ptt2) {
    url.searchParams.set('ptt2', '0x' + currentSettings.ptt2.toString(16));
  }
  if (currentSettings.audioRxGain !== defaults.audioRxGain) {
    url.searchParams.set('rxGain', currentSettings.audioRxGain);
  }
  if (currentSettings.audioTxBoost !== defaults.audioTxBoost) {
    url.searchParams.set('txBoost', currentSettings.audioTxBoost ? '1' : '0');
  }
  if (currentSettings.vcosLevel !== defaults.vcosLevel) {
    url.searchParams.set('vcosLvl', currentSettings.vcosLevel);
  }
  if (currentSettings.vcosTimeout !== defaults.vcosTimeout) {
    url.searchParams.set('vcosTim', currentSettings.vcosTimeout);
  }
  if (currentSettings.vpttLevel !== defaults.vpttLevel) {
    url.searchParams.set('vpttLvl', currentSettings.vpttLevel);
  }
  if (currentSettings.vpttTimeout !== defaults.vpttTimeout) {
    url.searchParams.set('vpttTim', currentSettings.vpttTimeout);
  }
  if (currentSettings.foxVolume !== defaults.foxVolume) {
    url.searchParams.set('foxVol', currentSettings.foxVolume);
  }
  if (currentSettings.foxWpm !== defaults.foxWpm) {
    url.searchParams.set('foxWpm', currentSettings.foxWpm);
  }
  if (currentSettings.foxInterval !== defaults.foxInterval) {
    url.searchParams.set('foxInt', currentSettings.foxInterval);
  }
  if (currentSettings.foxMessage !== defaults.foxMessage) {
    url.searchParams.set('foxMsg', currentSettings.foxMessage);
  }
  if (normalizeHex(currentSettings.usbVid) !== normalizeHex(defaults.usbVid)) {
    url.searchParams.set('vid', currentSettings.usbVid);
  }
  if (normalizeHex(currentSettings.usbPid) !== normalizeHex(defaults.usbPid)) {
    url.searchParams.set('pid', currentSettings.usbPid);
  }

  return url.toString();
}

function collectUISettings() {
  return {
    ptt1: collectPTTValue('ptt1'),
    ptt2: collectPTTValue('ptt2'),
    audioRxGain: parseInt(document.querySelector('#audio-rx-gain')?.value || 0),
    audioTxBoost: !!document.querySelector('#audio-tx-boost')?.checked,
    vcosLevel: parseInt(document.querySelector('#vcos-level')?.value || 0),
    vcosTimeout: parseInt(document.querySelector('#vcos-timeout')?.value || 0),
    vpttLevel: parseInt(document.querySelector('#vptt-level')?.value || 0),
    vpttTimeout: parseInt(document.querySelector('#vptt-timeout')?.value || 0),
    foxVolume: parseInt(document.querySelector('#fox-volume')?.value || 0),
    foxWpm: parseInt(document.querySelector('#fox-wpm')?.value || 0),
    foxInterval: parseInt(document.querySelector('#fox-interval')?.value || 0),
    foxMessage: document.querySelector('#fox-message')?.value || '',
    usbVid: document.querySelector('#usb-vid')?.value || '',
    usbPid: document.querySelector('#usb-pid')?.value || '',
  };
}

function areSettingsEqual(s1, s2) {
  if (!s1 || !s2) return false;
  return (
    s1.ptt1 === s2.ptt1 &&
    s1.ptt2 === s2.ptt2 &&
    s1.audioRxGain === s2.audioRxGain &&
    s1.audioTxBoost === s2.audioTxBoost &&
    s1.vcosLevel === s2.vcosLevel &&
    s1.vcosTimeout === s2.vcosTimeout &&
    s1.vpttLevel === s2.vpttLevel &&
    s1.vpttTimeout === s2.vpttTimeout &&
    s1.foxVolume === s2.foxVolume &&
    s1.foxWpm === s2.foxWpm &&
    s1.foxInterval === s2.foxInterval &&
    s1.foxMessage === s2.foxMessage &&
    normalizeHex(s1.usbVid) === normalizeHex(s2.usbVid) &&
    normalizeHex(s1.usbPid) === normalizeHex(s2.usbPid)
  );
}

function updateSettingsStatus(isPresetLoaded = false) {
  if (!hidDevice) {
    if (isPresetLoaded) hasOfflineEdits = true;
    showSettingsStatus(null);
    checkMatchingPreset();
    aiocSectionTracker?.refresh();
    return;
  }

  const current = collectUISettings();
  if (areSettingsEqual(current, appliedSettings)) {
    showSettingsStatus(matchStatus.state, matchStatus.msg, Boolean(matchStatus.ramOnly));
  } else {
    if (isPresetLoaded) {
      showSettingsStatus(
        'warning',
        '<strong>⚠️ Unsaved changes:</strong> Preset loaded. Click <em>Apply Temporarily</em> or <em>Save Permanently</em> below to send these settings to the AIOC.'
      );
    } else {
      showSettingsStatus(
        'warning',
        '<strong>⚠️ Unsaved changes:</strong> You have edited settings on this page that are not yet sent to the AIOC. Click <em>Apply Temporarily</em> or <em>Save Permanently</em> below.'
      );
    }
  }
  checkMatchingPreset();
  aiocSectionTracker?.refresh();
}

function showSettingsStatus(state, msg, ramOnly = false) {
  const banner = document.querySelector('#settings-status-banner');

  if (banner) {
    if (!state) {
      banner.hidden = true;
    } else {
      banner.hidden = false;
      banner.className = `alert-box details-spaced-top ${state}`;
      banner.innerHTML = msg;
    }
  }

  if (aiocStickyBar) {
    if (state === 'warning') {
      aiocStickyBar.setState({
        type: 'warning',
        message: 'Unsaved changes — save permanently before disconnecting.',
        disabled: !hidDevice,
      });
    } else if (ramOnly) {
      aiocStickyBar.setState({
        type: 'info',
        message: 'Temporary settings active (resets on unplug).',
        disabled: !hidDevice,
      });
    } else {
      aiocStickyBar.setState({ type: null, message: '', disabled: true });
    }
  }
}

// Helper sizing function (moved to file-level scope)
function niceSize(n) {
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

const diagLogHistory = [];

// Log helper
function log(type, msg, module = null) {
  const targetModule = module;
  const time = new Date().toLocaleTimeString();

  // Detect download/erase/backup phase from logs
  if (msg.includes('Erasing DFU device memory') || msg.includes('Erasing DFU device')) {
    currentFlashPhase = 'erase';
  } else if (msg.includes('Copying data') || msg.includes('Writing firmware')) {
    currentFlashPhase = 'write';
  } else if (msg.includes('Reading')) {
    currentFlashPhase = 'backup';
  }

  // Strip HTML tags for developer console logs
  const plainTextMsg = msg.replace(/<[^>]*>/g, '');
  const logPrefix = (targetModule || 'app').toUpperCase();
  const consoleMsg = `[${time}] [${logPrefix}] ${plainTextMsg}`;
  diagLogHistory.push(consoleMsg);
  if (diagLogHistory.length > 25) {
    diagLogHistory.shift();
  }

  if (type === 'error') {
    console.error(consoleMsg);
  } else if (type === 'warning') {
    console.warn(consoleMsg);
  } else if (type === 'debug') {
    console.debug(consoleMsg);
  } else {
    console.log(consoleMsg);
  }

  // Skip showing debug logs or unrouted logs in on-page alerts
  if (type === 'debug' || !targetModule) return;

  // Update on-page alert box
  const alertEl = document.querySelector(`#${targetModule}-alert`);
  if (alertEl) {
    alertEl.className = `alert-box ${type}`;
    alertEl.textContent = msg;
    alertEl.hidden = false;
  }
}

function logHtml(type, html, module = null) {
  if (!module) return;

  const alertEl = document.querySelector(`#${module}-alert`);
  if (alertEl) {
    alertEl.className = `alert-box ${type}`;
    alertEl.innerHTML = html;
    alertEl.hidden = false;
  }
}

function logConnectionTroubleshoot(type, bodyHtml, detailsId, module) {
  const os = detectOS();
  const osLabel = os === 'linux' ? 'Linux' : os === 'macos' ? 'macOS' : 'Windows';
  const btnId = `${module}-open-troubleshoot-btn`;
  logHtml(
    type,
    `${bodyHtml}<div><button id="${btnId}" type="button" class="btn btn-secondary troubleshoot-inline-btn">View ${osLabel} Setup Guide</button></div>`,
    module
  );
  document.getElementById(btnId)?.addEventListener('click', () => {
    openOsTroubleshoot(detailsId, os);
  });
}

function logInfo(msg, module = null) {
  log('info', msg, module);
}
function logWarning(msg, module = null) {
  log('warning', msg, module);
}
function logError(msg, module = null) {
  log('error', msg, module);
}
function logDebug(msg) {
  console.debug(`[DEBUG] ${msg}`);
}
function logSuccess(msg, module = null) {
  log('success', msg, module);
}
function logSuccessHtml(html, module = null) {
  logHtml('success', html, module);
}

function hideAlert(module) {
  const alertEl = document.querySelector(`#${module}-alert`);
  if (alertEl) {
    alertEl.hidden = true;
  }
}

function hideProgressContainerDelay(ms = 5000) {
  if (progressHideTimeout) {
    clearTimeout(progressHideTimeout);
  }
  progressHideTimeout = setTimeout(() => {
    const container = document.querySelector('#dfu-progress-container');
    if (container) {
      container.style.display = 'none';
    }
    const progressEl = document.querySelector('#dfu-progress');
    if (progressEl) {
      progressEl.value = 0;
    }
    progressHideTimeout = null;
  }, ms);
}

// UI Progress logger interface for DFU
function logProgress(done, total) {
  if (progressHideTimeout) {
    clearTimeout(progressHideTimeout);
    progressHideTimeout = null;
  }
  const container = document.querySelector('#dfu-progress-container');
  if (container) {
    container.style.display = 'block';
  }

  const progressEl = document.querySelector('#dfu-progress');
  if (!progressEl) return;

  const statusEl = document.querySelector('#dfu-progress-status');
  if (statusEl) {
    statusEl.style.display = 'block';
  }

  if (typeof total === 'undefined') {
    progressEl.removeAttribute('value');
    logDebug(`Progress: ${done} bytes`);

    if (statusEl) {
      statusEl.innerHTML = `Operation in progress... (Processed <strong>${niceSize(done)}</strong>)`;
    }
    return;
  }

  progressEl.max = 100;
  let pct = 0;

  if (currentFlashPhase === 'erase') {
    // Erase phase: scale from 0% to 20%
    pct = Math.round((done / total) * 20);
    progressEl.value = pct;

    if (statusEl) {
      const erasePct = Math.round((done / total) * 100);
      statusEl.innerHTML = `Erasing device memory... <strong>${erasePct}%</strong>`;
    }
  } else {
    // Write/Backup phase: scale from 20% to 100% (or 0-100% if backup)
    const isBackup = currentFlashPhase === 'backup';
    const base = isBackup ? 0 : 20;
    const scale = isBackup ? 100 : 80;

    const subPct = Math.round((done / total) * scale);
    pct = base + subPct;
    progressEl.value = pct;

    if (statusEl) {
      const phasePct = Math.round((done / total) * 100);
      let actionText = isBackup ? 'Reading from AIOC...' : 'Writing to AIOC...';
      statusEl.innerHTML = `${actionText} <strong>${phasePct}%</strong> (${niceSize(done)} of ${niceSize(total)})`;
    }
  }
  logDebug(`Progress: ${pct}%`);
}

// Helper: formats hex numbers nicely
function hex16(n) {
  return '0x' + n.toString(16).padStart(4, '0').toUpperCase();
}
function hex32(n) {
  return '0x' + n.toString(16).padStart(8, '0').toUpperCase();
}

// Helper: Wraps a promise with a timeout
function withTimeout(promise, ms, timeoutError) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutError));
    }, ms);

    promise.then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/* ==========================================================================
   WebHID Implementation (Configuration Mode)
   ========================================================================== */

async function sendHIDFeature(device, cmdCode, address, value) {
  // 6 bytes payload for Report ID 0:
  // Byte 0: Command (1 byte)
  // Byte 1: Register Address (1 byte)
  // Bytes 2-5: Value (Uint32, 4 bytes, little-endian)
  const payload = new Uint8Array(6);
  const view = new DataView(payload.buffer);
  payload[0] = cmdCode;
  payload[1] = address;
  view.setUint32(2, value, true); // little-endian

  await device.sendFeatureReport(0x00, payload);
}

async function readRegister(device, address) {
  await sendHIDFeature(device, Command.NONE, address, 0x00000000);
  const response = await device.receiveFeatureReport(0x00);

  // WebHID may omit the report ID byte for Report ID 0 depending on the platform/OS:
  // - 6-byte response: [cmd, addr, v0, v1, v2, v3] -> value starts at offset 2
  // - 7-byte response: [reportId, cmd, addr, v0, v1, v2, v3] -> value starts at offset 3
  if (response.byteLength < 6) {
    throw new HidDeviceError(`Short feature report received: ${response.byteLength} bytes`);
  }
  const offset = response.byteLength >= 7 ? 3 : 2;
  return response.getUint32(offset, true);
}

async function writeRegister(device, address, value) {
  await sendHIDFeature(device, Command.WRITESTROBE, address, value);
}

async function connectHID() {
  await disconnectDFU(); // Prevent concurrent USB access
  await window.disconnectTestUtilInterfaces?.();
  const btn = document.querySelector('#btn-connect-hid');
  if (btn) btn.disabled = true;
  try {
    logInfo('Requesting AIOC HID device...', 'hid');
    trackPostHog('connect_device_attempt', { mode: 'hid' });
    trackGA('connect_hid_attempt');
    const devices = await navigator.hid.requestDevice({
      filters: [{ vendorId: AIOC_USB_VID, productId: AIOC_USB_PID }, { vendorId: CM108_USB_VID }],
    });

    if (devices.length === 0) {
      logWarning(
        'No device selected. Check your USB data cable and ensure the AIOC is not in Update Mode.',
        'hid'
      );
      if (btn) btn.disabled = false;
      return;
    }

    hidDevice = devices.find(hasHidFeatureReports) || devices[0];
    await hidDevice.open();
    logSuccess(`Connected to HID: ${hidDevice.productName}`, 'hid');

    // Validate if this interface supports feature reports (i.e. is the AIOC configuration interface)
    const hasFeatureReports = hasHidFeatureReports(hidDevice);

    if (!hasFeatureReports) {
      const warningHtml = `
                <strong>Connection failed: Selected interface does not support configuration.</strong>
                <p style="margin-top: 0.5rem;">To resolve this:</p>
                <ul>
                    <li>If your device is running firmware v1.3.0 or later, make sure to select the <strong>"AIOC HID"</strong> interface in the browser prompt (not "CM108").</li>
                    <li>If "AIOC HID" is not visible or you are on firmware v1.2.0 or older, please upgrade your AIOC firmware to v1.3.0+ using the <strong>Update Firmware</strong> tab.</li>
                </ul>
            `;
      logHtml('error', warningHtml, 'hid');
      trackException(new Error('Selected HID interface does not support configuration'), {
        module: 'hid',
        action: 'connect_hid',
      });
      await hidDevice.close();
      hidDevice = null;
      if (btn) btn.disabled = false;
      return;
    }

    // Check magic register
    const magicVal = await readRegister(hidDevice, Register.MAGIC);
    const magicStr = String.fromCharCode(
      magicVal & 0xff,
      (magicVal >> 8) & 0xff,
      (magicVal >> 16) & 0xff,
      (magicVal >> 24) & 0xff
    );

    logInfo(`Device Magic: "${magicStr}" (${hex32(magicVal)})`, 'hid');
    if (magicStr !== 'AIOC') {
      logWarning("Device magic does not match 'AIOC'. Settings might not behave correctly.", 'hid');
      trackPostHog('device_magic_mismatch', { magic: magicStr });
    }

    document.querySelector('#hid-status').textContent = 'Connected';
    document.querySelector('#hid-status').className = 'status-pill status-connected';
    if (btn) {
      btn.textContent = 'Disconnect';
      btn.disabled = false;
    }
    // Snapshot any offline/link edits before reading device state
    const offlineSettings = collectUISettings();
    const shouldPromptOffline = hasOfflineEdits;

    enableHIDControls(true);

    // Read everything from device into appliedSettings
    await readAllSettings();

    if (shouldPromptOffline && !areSettingsEqual(offlineSettings, appliedSettings)) {
      const keepOffline = confirm(
        'The settings currently in the form differ from your connected AIOC.\n\n' +
          "Click OK to keep the form's settings (so you can review and save them to the AIOC).\n" +
          "Click Cancel to load the AIOC's current settings instead."
      );
      if (keepOffline) {
        applyUISettings(offlineSettings);
        logInfo(
          'Kept form settings on top of the connected AIOC. Review and save when ready.',
          'hid'
        );
        updateSettingsStatus();
      } else {
        logInfo('Loaded current settings from connected AIOC.', 'hid');
      }
    }
    hasOfflineEdits = false;

    trackPostHog('connect_device_success', {
      mode: 'hid',
      device_name: hidDevice.productName,
    });
  } catch (err) {
    const isUserCancel =
      err.name === 'NotFoundError' &&
      (err.message.includes('No device selected') || err.message.includes('requestDevice'));
    if (isUserCancel) {
      logConnectionTroubleshoot(
        'warning',
        `<p><strong>No AIOC HID device selected.</strong> ${getOsConnectionHint('usb')}</p>`,
        'hid-troubleshoot-details',
        'hid'
      );
    } else if (err.name === 'SecurityError') {
      logConnectionTroubleshoot(
        'error',
        `<p><strong>USB/HID permission denied:</strong> ${escapeHtml(err.message)}</p><p>${getOsConnectionHint('usb')}</p>`,
        'hid-troubleshoot-details',
        'hid'
      );
      trackException(err, { module: 'hid', action: 'connect_hid' });
    } else if (err.name === 'NetworkError' || /unable to claim/i.test(err.message || '')) {
      logConnectionTroubleshoot(
        'error',
        `<p><strong>Device busy:</strong> Another application (such as CHIRP, Direwolf, or ModemManager on Linux) is using the AIOC.</p>`,
        'hid-troubleshoot-details',
        'hid'
      );
      trackException(err, { module: 'hid', action: 'connect_hid' });
    } else {
      logError(`HID connection failed: ${err.message}`, 'hid');
      trackException(err, { module: 'hid', action: 'connect_hid' });
    }
    if (btn) {
      btn.textContent = 'Connect AIOC';
      btn.disabled = false;
    }
  }
}

async function disconnectHID() {
  if (hidDevice) {
    const btn = document.querySelector('#btn-connect-hid');
    if (btn) btn.disabled = true;
    try {
      await hidDevice.close();
      logInfo('HID interface closed.', 'hid');
      trackPostHog('disconnect_device', { mode: 'hid' });
    } catch (err) {
      logError(`Error closing HID device: ${err.message}`, 'hid');
      trackException(err, { module: 'hid', action: 'disconnect_hid' });
    } finally {
      hidDevice = null;
      originalDeviceVid = null;
      originalDevicePid = null;
      appliedSettings = null;
      matchStatus = { state: null, msg: '' };
      document.querySelector('#hid-status').textContent = 'Disconnected';
      document.querySelector('#hid-status').className = 'status-pill status-disconnected';
      if (btn) {
        btn.textContent = 'Connect AIOC';
        btn.disabled = false;
      }
      hasOfflineEdits = true;
      enableHIDControls(false);
      checkMatchingPreset();
      showSettingsStatus(null);
    }
  }
}

function enableHIDControls(enable) {
  const formFields = document.querySelectorAll(
    '#hid-panel input, #hid-panel select, #hid-panel .btn-preset, #btn-share-link'
  );
  formFields.forEach((el) => (el.disabled = false));
  const deviceOnlyButtons = [
    '#btn-read-settings',
    '#btn-write-settings',
    '#btn-save-settings',
    '#btn-load-defaults',
    '#btn-reboot-hid',
  ];
  deviceOnlyButtons.forEach((selector) => {
    const el = document.querySelector(selector);
    if (el) el.disabled = !enable;
  });
  const hint = document.querySelector('#hid-connect-hint');
  if (hint) hint.hidden = enable;
  const lockedHint = document.querySelector('#hid-locked-hint');
  if (lockedHint) lockedHint.hidden = enable;
}

async function readAllSettings(showLoadedBanner = false) {
  if (!hidDevice) return;
  try {
    logDebug('Reading settings from AIOC registers...');
    trackPostHog('read_settings_attempt');

    // Clear active presets class on read
    document.querySelectorAll('.btn-preset').forEach((btn) => btn.classList.remove('active'));

    // PTT1 (IOMUX0) & PTT2 (IOMUX1)
    const ptt1Val = await readRegister(hidDevice, Register.AIOC_IOMUX0);
    const ptt2Val = await readRegister(hidDevice, Register.AIOC_IOMUX1);
    updatePTTCheckboxes('ptt1', ptt1Val);
    updatePTTCheckboxes('ptt2', ptt2Val);
    logDebug(`PTT1 Sources: ${hex32(ptt1Val)} | PTT2 Sources: ${hex32(ptt2Val)}`);

    // Audio RX (0x72) & TX (0x78)
    const audioRx = await readRegister(hidDevice, Register.AUDIO_RX);
    const audioTx = await readRegister(hidDevice, Register.AUDIO_TX);
    document.querySelector('#audio-rx-gain').value = audioRx & 0x07; // gain index (0-4)
    document.querySelector('#audio-tx-boost').checked = (audioTx & 0x0100) !== 0;
    logDebug(`RX Gain: ${audioRx & 0x07} | TX Boost: ${(audioTx & 0x0100) !== 0 ? 'ON' : 'OFF'}`);

    // Squelch (VCOS) Level (0x92) & Timeout (0x94)
    const vcosLvl = await readRegister(hidDevice, Register.VCOS_LVLCTRL);
    const vcosTim = await readRegister(hidDevice, Register.VCOS_TIMCTRL);
    document.querySelector('#vcos-level').value = vcosLvl;
    document.querySelector('#vcos-timeout').value = vcosTim;
    logDebug(`VCOS Level: ${vcosLvl} | VCOS Timeout: ${vcosTim} ms`);

    // VPTT Level (0x82) & Timeout (0x84)
    const vpttLvl = await readRegister(hidDevice, Register.VPTT_LVLCTRL);
    const vpttTim = await readRegister(hidDevice, Register.VPTT_TIMCTRL);
    document.querySelector('#vptt-level').value = vpttLvl;
    document.querySelector('#vptt-timeout').value = vpttTim;
    logDebug(`VPTT Level: ${vpttLvl} | VPTT Timeout: ${vpttTim} ms`);

    // Foxhunt Configuration (0xA0)
    const foxCtrl = await readRegister(hidDevice, Register.FOXHUNT_CTRL);
    const volume = (foxCtrl >> 16) & 0xffff;
    const wpm = (foxCtrl >> 8) & 0xff;
    const interval = foxCtrl & 0xff;
    document.querySelector('#fox-volume').value = volume;
    document.querySelector('#fox-wpm').value = wpm;
    document.querySelector('#fox-interval').value = interval;
    logDebug(`Foxhunt Config: Vol=${volume}, Speed=${wpm} WPM, Interval=${interval}s`);

    // Foxhunt Morse Message (0xA2 - 0xA5)
    const msgWord0 = await readRegister(hidDevice, Register.FOXHUNT_MSG0);
    const msgWord1 = await readRegister(hidDevice, Register.FOXHUNT_MSG1);
    const msgWord2 = await readRegister(hidDevice, Register.FOXHUNT_MSG2);
    const msgWord3 = await readRegister(hidDevice, Register.FOXHUNT_MSG3);

    const textDecoder = new TextDecoder('ascii');
    const msgBytes = new Uint8Array(16);
    const view = new DataView(msgBytes.buffer);
    view.setUint32(0, msgWord0, true);
    view.setUint32(4, msgWord1, true);
    view.setUint32(8, msgWord2, true);
    view.setUint32(12, msgWord3, true);

    // Strip trailing nulls for display
    let endIdx = msgBytes.indexOf(0);
    if (endIdx === -1) endIdx = 16;
    const msgText = textDecoder.decode(msgBytes.slice(0, endIdx));
    document.querySelector('#fox-message').value = msgText;
    logDebug(`Foxhunt Message: "${msgText}"`);

    // USB ID Override (0x08)
    const usbidVal = await readRegister(hidDevice, Register.USBID);
    const vid = usbidVal & 0xffff;
    const pid = (usbidVal >> 16) & 0xffff;
    document.querySelector('#usb-vid').value = hex16(vid);
    document.querySelector('#usb-pid').value = hex16(pid);
    logDebug(`USB VID/PID: ${hex16(vid)}:${hex16(pid)}`);

    // Save initial values
    originalDeviceVid = vid;
    originalDevicePid = pid;

    logDebug('Registers loaded successfully.');
    appliedSettings = collectUISettings();
    aiocSectionTracker?.snapshot();
    matchStatus = showLoadedBanner
      ? { state: 'success', msg: '<strong>Settings reloaded</strong> from AIOC.' }
      : { state: null, msg: '' };
    updateSettingsStatus();
    trackPostHog('read_settings_success');
  } catch (err) {
    showSettingsStatus('error', `Failed reading registers: ${err.message}`);
    trackException(err, { module: 'hid', action: 'read_settings' });
  }
}

function checkMatchingPreset() {
  // Clear all active presets first
  document.querySelectorAll('.btn-preset').forEach((btn) => btn.classList.remove('active'));

  const ptt1Val = collectPTTValue('ptt1');
  const ptt2Val = collectPTTValue('ptt2');
  const rxGain = parseInt(document.querySelector('#audio-rx-gain').value);
  const txBoost = document.querySelector('#audio-tx-boost').checked;
  const vcosLvl = parseInt(document.querySelector('#vcos-level').value) || 0;
  const vcosTim = parseInt(document.querySelector('#vcos-timeout').value) || 0;
  const vpttLvl = parseInt(document.querySelector('#vptt-level').value) || 0;
  const vpttTim = parseInt(document.querySelector('#vptt-timeout').value) || 0;
  const vidVal = document.querySelector('#usb-vid').value.trim().toLowerCase();
  const pidVal = document.querySelector('#usb-pid').value.trim().toLowerCase();
  const foxVolume = parseInt(document.querySelector('#fox-volume').value, 10);
  const foxWpm = parseInt(document.querySelector('#fox-wpm').value, 10);
  const foxInterval = parseInt(document.querySelector('#fox-interval').value, 10);
  const foxMessage = document.querySelector('#fox-message').value.trim();
  const isFoxDefault =
    foxMessage === '' && foxInterval === 0 && foxWpm === 20 && foxVolume === 32768;

  if (!isFoxDefault) {
    return;
  }

  // Standardize hex strings (e.g. 0x1209 vs 1209)
  const normalizeHex = (str) => {
    if (!str) return '';
    if (str.startsWith('0x')) return str;
    return '0x' + str;
  };
  const vid = normalizeHex(vidVal);
  const pid = normalizeHex(pidVal);

  // 1. Default Config preset
  const isDefault =
    ptt1Val === (PTTSource.CM108GPIO3 | PTTSource.SERIALDTRNRTS) &&
    ptt2Val === PTTSource.CM108GPIO4 &&
    rxGain === 0 &&
    !txBoost &&
    vcosLvl === 256 &&
    vcosTim === 3200 &&
    vpttLvl === 16 &&
    vpttTim === 320 &&
    vid === '0x1209' &&
    pid === '0x7388';
  if (isDefault) {
    document.querySelector('#preset-defaults')?.classList.add('active');
    return;
  }

  // 2. CHIRP Programming preset
  const isChirp =
    ptt1Val === (PTTSource.SERIALRTS | PTTSource.SERIALDTR) &&
    ptt2Val === 0 &&
    rxGain === 0 &&
    !txBoost &&
    vcosLvl === 256 &&
    vcosTim === 3200 &&
    vpttLvl === 16 &&
    vpttTim === 320 &&
    vid === '0x1209' &&
    pid === '0x7388';
  if (isChirp) {
    document.querySelector('#preset-chirp')?.classList.add('active');
    return;
  }

  // 3. Digital Modes preset
  const isSoundcard =
    ptt1Val === PTTSource.CM108GPIO1 &&
    ptt2Val === 0 &&
    rxGain === 0 &&
    !txBoost &&
    vcosLvl === 256 &&
    vcosTim === 3200 &&
    vpttLvl === 16 &&
    vpttTim === 320 &&
    vid === '0x1209' &&
    pid === '0x7388';
  if (isSoundcard) {
    document.querySelector('#preset-soundcard')?.classList.add('active');
    return;
  }

  // 4. AllStarLink preset
  const isASL =
    ptt1Val === (PTTSource.CM108GPIO3 | PTTSource.SERIALDTRNRTS) &&
    ptt2Val === PTTSource.CM108GPIO4 &&
    rxGain === 0 &&
    !txBoost &&
    vcosLvl === 256 &&
    vcosTim === 1500 &&
    vpttLvl === 16 &&
    vpttTim === 320 &&
    vid === '0x0d8c' &&
    pid === '0x000c';
  if (isASL) {
    document.querySelector('#preset-asl')?.classList.add('active');
    return;
  }
}

function updatePTTCheckboxes(prefix, value) {
  document.querySelectorAll(`input[id^="${prefix}-"]`).forEach((el) => {
    const flagName = el.id.split('-')[1].toUpperCase();
    if (PTTSource[flagName] !== undefined) {
      el.checked = (value & PTTSource[flagName]) !== 0;
    }
  });
}

function collectPTTValue(prefix) {
  let value = 0x00000000;
  document.querySelectorAll(`input[id^="${prefix}-"]`).forEach((el) => {
    if (el.checked) {
      const flagName = el.id.split('-')[1].toUpperCase();
      if (PTTSource[flagName] !== undefined) {
        value |= PTTSource[flagName];
      }
    }
  });
  return value;
}

async function writeAllSettings(store = false) {
  if (!hidDevice) {
    showSettingsStatus('error', 'Device not connected.');
    return;
  }

  // Check if USB ID has been modified from original value read from device
  const vidStr = document.querySelector('#usb-vid').value.trim();
  const pidStr = document.querySelector('#usb-pid').value.trim();
  const hex4Regex = /^(0x)?[0-9a-f]{4}$/i;
  if (!hex4Regex.test(vidStr) || !hex4Regex.test(pidStr)) {
    showSettingsStatus(
      'error',
      'USB VID and PID must each be a 4-digit hex value (e.g. 0x1209 and 0x7388).'
    );
    return;
  }
  const vid = parseInt(
    vidStr.startsWith('0x') || vidStr.startsWith('0X') ? vidStr : '0x' + vidStr,
    16
  );
  const pid = parseInt(
    pidStr.startsWith('0x') || pidStr.startsWith('0X') ? pidStr : '0x' + pidStr,
    16
  );

  if (originalDeviceVid !== null && originalDevicePid !== null) {
    if (vid !== originalDeviceVid || pid !== originalDevicePid) {
      const lockoutWarning = !isSupportedAiocUsbId(vid, pid)
        ? `\n\nIMPORTANT: This web configurator only detects the default AIOC USB ID (0x1209:0x7388) and C-Media CM108 USB IDs (0x0D8C:*) in normal mode. Once saved and rebooted, this page will NOT be able to reconnect on the Configure tab—you will need to short the hardware BOOT pins for DFU recovery or use aioc-util to restore 0x1209:0x7388.`
        : '';
      const confirmed = confirm(
        `⚠️ WARNING: You are changing the USB Vendor ID (VID) / Product ID (PID) from the values currently read on the device.\n\n` +
          `Current: ${hex16(originalDeviceVid)}:${hex16(originalDevicePid)}\n` +
          `New: ${hex16(vid)}:${hex16(pid)}\n\n` +
          `This will change how your operating system and browser recognize the device when it reboots.${lockoutWarning}\n\n` +
          `Are you sure you want to proceed with this change?`
      );
      if (!confirmed) {
        showSettingsStatus('warning', 'USB ID override change cancelled. Settings not applied.');
        return;
      }
    }
  }

  trackPostHog('write_settings_attempt', { persistent: store });

  try {
    logDebug('Writing settings to registers...');

    // PTT settings
    const ptt1Val = collectPTTValue('ptt1');
    const ptt2Val = collectPTTValue('ptt2');
    await writeRegister(hidDevice, Register.AIOC_IOMUX0, ptt1Val);
    await writeRegister(hidDevice, Register.AIOC_IOMUX1, ptt2Val);

    // Audio
    const rxGainIdx = parseInt(document.querySelector('#audio-rx-gain').value);
    const txBoostOn = document.querySelector('#audio-tx-boost').checked;
    await writeRegister(hidDevice, Register.AUDIO_RX, rxGainIdx);
    await writeRegister(
      hidDevice,
      Register.AUDIO_TX,
      txBoostOn ? TXBoost.TXBOOSTON : TXBoost.TXBOOSTOFF
    );

    // Squelch / VCOS
    const vcosLvl = parseInt(document.querySelector('#vcos-level').value) || 0;
    const vcosTim = parseInt(document.querySelector('#vcos-timeout').value) || 0;
    await writeRegister(hidDevice, Register.VCOS_LVLCTRL, vcosLvl);
    await writeRegister(hidDevice, Register.VCOS_TIMCTRL, vcosTim);

    // VPTT
    const vpttLvl = parseInt(document.querySelector('#vptt-level').value) || 0;
    const vpttTim = parseInt(document.querySelector('#vptt-timeout').value) || 0;
    await writeRegister(hidDevice, Register.VPTT_LVLCTRL, vpttLvl);
    await writeRegister(hidDevice, Register.VPTT_TIMCTRL, vpttTim);

    // Foxhunt config
    const volume = parseInt(document.querySelector('#fox-volume').value) || 0;
    const wpm = parseInt(document.querySelector('#fox-wpm').value) || 0;
    const interval = parseInt(document.querySelector('#fox-interval').value) || 0;
    const foxCtrlVal = (volume << 16) | (wpm << 8) | interval;
    await writeRegister(hidDevice, Register.FOXHUNT_CTRL, foxCtrlVal);

    // Foxhunt Morse Message
    const msgText = document.querySelector('#fox-message').value || '';
    const encoder = new TextEncoder();
    const asciiBytes = encoder.encode(msgText);
    const paddedBytes = new Uint8Array(16);
    paddedBytes.set(asciiBytes.slice(0, 16));

    const view = new DataView(paddedBytes.buffer);
    const w0 = view.getUint32(0, true);
    const w1 = view.getUint32(4, true);
    const w2 = view.getUint32(8, true);
    const w3 = view.getUint32(12, true);

    await writeRegister(hidDevice, Register.FOXHUNT_MSG0, w0);
    await writeRegister(hidDevice, Register.FOXHUNT_MSG1, w1);
    await writeRegister(hidDevice, Register.FOXHUNT_MSG2, w2);
    await writeRegister(hidDevice, Register.FOXHUNT_MSG3, w3);

    // USB ID Override (uses validated vid/pid from above)
    const usbidVal = ((pid & 0xffff) << 16) | (vid & 0xffff);
    await writeRegister(hidDevice, Register.USBID, usbidVal);

    logDebug('Settings written to device RAM successfully.');

    if (store) {
      logDebug('Saving settings to persistent Flash memory...');
      await sendHIDFeature(hidDevice, Command.STORE, 0, 0);
      logDebug('Settings permanently saved.');

      appliedSettings = collectUISettings();
      aiocSectionTracker?.snapshot();
      matchStatus = {
        state: 'success',
        msg: '<strong>✅ Permanently Saved:</strong> Settings are written to persistent flash memory and will survive unplugging/rebooting.',
      };
      updateSettingsStatus();
      trackPostHog('write_settings_success', { persistent: true, ...appliedSettings });
      trackGA('save_settings_permanent', appliedSettings);
    } else {
      appliedSettings = collectUISettings();
      aiocSectionTracker?.snapshot();
      matchStatus = {
        state: 'info',
        ramOnly: true,
        msg: '<strong>ℹ️ Temporarily Applied:</strong> Changes are active but will reset if the AIOC is unplugged. Click <em>Save Permanently to AIOC</em> to write them permanently.',
      };
      updateSettingsStatus();
      trackPostHog('write_settings_success', { persistent: false, ...appliedSettings });
    }
  } catch (err) {
    showSettingsStatus('error', `Failed writing settings: ${err.message}`);
    trackException(err, { module: 'hid', action: 'write_settings', persistent: store });
  }
}

function hasUnsavedAiocChanges() {
  return Boolean(
    hidDevice && appliedSettings && !areSettingsEqual(collectUISettings(), appliedSettings)
  );
}

async function loadDefaults() {
  if (!hidDevice) return;
  if (
    hasUnsavedAiocChanges() &&
    !confirm(
      'You have unsaved changes that have not been saved to the AIOC. Restore factory defaults and discard your changes?'
    )
  ) {
    return;
  }
  try {
    logDebug('Resetting AIOC registers to factory defaults...');
    trackPostHog('load_defaults_attempt');
    await sendHIDFeature(hidDevice, Command.DEFAULTS, 0, 0);
    logDebug('Factory defaults loaded. Reading registers...');
    await readAllSettings();
    matchStatus = {
      state: 'info',
      ramOnly: true,
      msg: '<strong>ℹ️ Defaults Loaded:</strong> Factory defaults applied to form. Click <em>Save Permanently to AIOC</em> to write them permanently.',
    };
    updateSettingsStatus();
    trackPostHog('load_defaults_success');
  } catch (err) {
    showSettingsStatus('error', `Failed to load defaults: ${err.message}`);
    trackException(err, { module: 'hid', action: 'load_defaults' });
  }
}

async function rebootDevice() {
  if (!hidDevice) return;
  if (
    hasUnsavedAiocChanges() &&
    !confirm(
      'You have unsaved changes that have not been saved to the AIOC. Restart the AIOC and discard your unsaved changes?'
    )
  ) {
    return;
  }
  try {
    logDebug('Rebooting device...');
    trackPostHog('reboot_device_attempt');
    await sendHIDFeature(hidDevice, Command.REBOOT, 0, 0);
    logSuccess('Reboot command sent.', 'hid');
    disconnectHID();
    trackPostHog('reboot_device_success');
  } catch (err) {
    showSettingsStatus('error', `Failed to reboot: ${err.message}`);
    trackException(err, { module: 'hid', action: 'reboot' });
  }
}

/* ==========================================================================
   WebUSB DFU Implementation (Firmware Flashing Mode)
   ========================================================================== */

async function getDFUDescriptorProperties(device) {
  let configIndex = 0;
  if (device.settings && device.settings.configuration) {
    let configValue = device.settings.configuration.configurationValue;
    let index = device.device_.configurations.findIndex(
      (c) => c.configurationValue === configValue
    );
    if (index !== -1) {
      configIndex = index;
    }
  }
  try {
    const data = await device.readConfigurationDescriptor(configIndex);
    let configDesc = dfu.parseConfigurationDescriptor(data);
    let funcDesc = null;
    for (let desc of configDesc.descriptors) {
      if (desc.bDescriptorType == 0x21 && desc.hasOwnProperty('bcdDFUVersion')) {
        funcDesc = desc;
        break;
      }
    }
    if (funcDesc) {
      return {
        WillDetach: (funcDesc.bmAttributes & 0x08) != 0,
        ManifestationTolerant: (funcDesc.bmAttributes & 0x04) != 0,
        CanUpload: (funcDesc.bmAttributes & 0x02) != 0,
        CanDnload: (funcDesc.bmAttributes & 0x01) != 0,
        TransferSize: funcDesc.wTransferSize,
        DetachTimeOut: funcDesc.wDetachTimeOut,
        DFUVersion: funcDesc.bcdDFUVersion,
      };
    }
  } catch (err) {
    logWarning(`Could not read DFU functional descriptor: ${err.message}`, 'dfu');
  }
  return {};
}

async function loadServerFirmware(url) {
  try {
    logInfo(`Fetching firmware from server: ${url}...`, 'dfu');
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Server returned status ${response.status}: ${response.statusText}`);
    }
    firmwareFile = await response.arrayBuffer();
    logSuccess(
      `Firmware loaded: ${url.split('/').pop()} (${firmwareFile.byteLength} bytes)`,
      'dfu'
    );
    document.querySelector('#step-write')?.classList.remove('inactive');
  } catch (err) {
    logError(`Failed to load firmware from server: ${err.message}`, 'dfu');
    firmwareFile = null;
    document.querySelector('#step-write')?.classList.add('inactive');
  }
}

async function trySoftwareRebootToDFU() {
  try {
    logInfo('Checking if AIOC is connected in normal configuration mode...', 'dfu');

    // Check if we already have an active HID connection
    if (hidDevice && hidDevice.opened) {
      logInfo('Active configuration connection found. Sending reboot command...', 'dfu');
      await sendHIDFeature(hidDevice, Command.REBOOT, 0, 0);
      logSuccess('Reboot command sent. Waiting for DFU bootloader...', 'dfu');
      await disconnectHID();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return true;
    }

    const hid_devices = await navigator.hid.getDevices();
    const aioc_hid = hid_devices.find(
      (d) => isSupportedAiocUsbId(d.vendorId, d.productId) && hasHidFeatureReports(d)
    );

    if (aioc_hid) {
      logInfo(
        'Found paired AIOC in configuration mode. Attempting automatic reboot to DFU bootloader...',
        'dfu'
      );
      if (!aioc_hid.opened) {
        await aioc_hid.open();
      }
      await sendHIDFeature(aioc_hid, Command.REBOOT, 0, 0);
      logSuccess('Reboot command sent to AIOC. Waiting for DFU bootloader to enumerate...', 'dfu');
      await aioc_hid.close();

      await new Promise((resolve) => setTimeout(resolve, 2500));
      return true;
    }
  } catch (err) {
    logWarning(`Software reboot attempt failed: ${err.message}`, 'dfu');
  }
  return false;
}

async function connectDFU(isAutoRetry = false, bootloaderOnly = false) {
  await disconnectHID(); // Prevent concurrent USB access conflicts
  await window.disconnectTestUtilInterfaces?.();
  hideAlert('dfu-write');
  const btn = document.querySelector('#btn-connect-dfu');
  if (btn) btn.disabled = true;
  try {
    logInfo('Scanning for USB DFU interfaces...', 'dfu');
    if (!isAutoRetry) {
      trackPostHog('connect_device_attempt', { mode: 'dfu' });
      trackGA('connect_dfu_attempt');
    }
    let dfu_devices = await dfu.findAllDfuInterfaces();

    // Filter to match DFU bootloader (0483:df11) AND normal-mode AIOC DFU runtime interface (1209:7388 or 0d8c:*)
    const isMatchingDfuInterface = (d) =>
      (d.device_.vendorId === STM32_DFU_VID && d.device_.productId === STM32_DFU_PID) ||
      (!bootloaderOnly && isSupportedAiocUsbId(d.device_.vendorId, d.device_.productId));
    dfu_devices = dfu_devices.filter(isMatchingDfuInterface);

    let didRebootToDfu = isAutoRetry;
    if (dfu_devices.length === 0 && !isAutoRetry && !bootloaderOnly) {
      const rebooted = await trySoftwareRebootToDFU();
      if (rebooted) {
        didRebootToDfu = true;
        logInfo('Scanning again for DFU bootloader...', 'dfu');
        dfu_devices = await dfu.findAllDfuInterfaces();
        dfu_devices = dfu_devices.filter(isMatchingDfuInterface);
      }
    }

    const showBootloaderPromptButton = (headline) => {
      if (btn) {
        btn.textContent = 'Connect AIOC for Update';
        btn.disabled = false;
      }
      logHtml(
        'info',
        `<p><strong>${headline}</strong></p>
         <p>Your AIOC is in Update Mode (green LED off). Grant browser access to <strong>STM32 BOOTLOADER</strong> to continue:</p>
         <div style="margin-top: 0.75rem;">
           <button id="btn-pair-dfu-bootloader" type="button" class="btn btn-accent">Select STM32 BOOTLOADER</button>
         </div>`,
        'dfu'
      );
      document
        .querySelector('#btn-pair-dfu-bootloader')
        ?.addEventListener('click', () => connectDFU(false, true));
    };

    let selected_device = null;
    if (dfu_devices.length === 0) {
      if (didRebootToDfu) {
        showBootloaderPromptButton('AIOC restarted into Update Mode.');
        return;
      }
      logInfo('No active DFU device found. Requesting USB DFU device from user...', 'dfu');
      const usbFilters = bootloaderOnly
        ? [{ vendorId: STM32_DFU_VID, productId: STM32_DFU_PID }]
        : [
            { vendorId: STM32_DFU_VID, productId: STM32_DFU_PID },
            { vendorId: AIOC_USB_VID, productId: AIOC_USB_PID },
            { vendorId: CM108_USB_VID },
          ];
      const rawUsbDevice = await navigator.usb.requestDevice({
        filters: usbFilters,
      });
      const interfaces = dfu.findDeviceDfuInterfaces(rawUsbDevice);
      if (interfaces.length === 0) {
        throw new dfu.DfuDeviceError('Selected device does not support USB DFU.');
      }
      // Use first interface
      selected_device = new dfu.Device(rawUsbDevice, interfaces[0]);
    } else if (dfu_devices.length === 1) {
      selected_device = dfu_devices[0];
    } else {
      logWarning('Multiple DFU interfaces found. Connecting to first one...', 'dfu');
      selected_device = dfu_devices[0];
    }

    logInfo('Opening DFU device...', 'dfu');
    try {
      const openTimeoutMsg =
        detectOS() === 'windows'
          ? 'Timeout opening USB device. This usually means Windows is missing the WinUSB driver for the DFU interface.'
          : 'Timeout opening USB device.';
      await withTimeout(selected_device.open(), 2500, openTimeoutMsg);
    } catch (error) {
      if (error.message.includes('Timeout opening USB device')) {
        if (detectOS() === 'windows') {
          let warningHtml = '';
          if (selected_device.device_.vendorId !== STM32_DFU_VID) {
            warningHtml = `
              <strong>Windows Driver Issue Detected</strong>
              <p>Your AIOC is in normal mode, but Windows is blocking access to its update interface (Interface 6).</p>
              <ul>
                <li>Open <a href="https://zadig.akeo.ie" target="_blank" rel="noopener">Zadig</a> &gt; <em>Options &gt; List All Devices</em> &gt; select <strong>AIOC DFU Runtime (Interface 6)</strong> &gt; install <strong>WinUSB</strong>.</li>
                <li>Or enter Update Mode manually using the <strong>BOOT</strong> pins (see guide below).</li>
              </ul>
            `;
          } else {
            warningHtml = `
              <strong>Windows Driver Issue Detected</strong>
              <p>Your AIOC is in Update Mode, but Windows is missing the <strong>WinUSB</strong> driver.</p>
              <ul>
                <li>Open <a href="https://zadig.akeo.ie" target="_blank" rel="noopener">Zadig</a> &gt; <em>Options &gt; List All Devices</em> &gt; select <strong>STM32 BOOTLOADER</strong> &gt; install <strong>WinUSB</strong>.</li>
              </ul>
            `;
          }
          logHtml('error', warningHtml, 'dfu');
        } else {
          logConnectionTroubleshoot(
            'error',
            `<p><strong>Timed out opening USB DFU device.</strong></p><p>${getOsConnectionHint('dfu')}</p>`,
            'dfu-troubleshoot-details',
            'dfu'
          );
        }
      } else {
        logError(`DFU Connection failed: ${error.message}`, 'dfu');
      }
      throw error;
    }

    // Read DFU functional descriptor details
    const desc = await getDFUDescriptorProperties(selected_device);

    let memorySummary = '';
    if (desc && Object.keys(desc).length > 0) {
      selected_device.properties = desc;
      dfuTransferSize = desc.TransferSize;
      dfuManifestationTolerant = desc.ManifestationTolerant;
      document.querySelector('#dfu-xfer-size').value = dfuTransferSize;

      logDebug(
        `DFU properties: Detach=${desc.WillDetach}, ManifestTolerant=${desc.ManifestationTolerant}, Upload=${desc.CanUpload}, Dnload=${desc.CanDnload}, XferSize=${desc.TransferSize}, DFUVer=${hex16(desc.DFUVersion)}`
      );

      // Convert to DfuSe.Device if DfuSe protocol is detected
      if (
        desc.DFUVersion === 0x011a ||
        selected_device.settings.alternate.interfaceProtocol === 0x02
      ) {
        logDebug('DfuSe protocol detected. Parsing memory sectors...');
        dfuDevice = new dfuse.Device(selected_device.device_, selected_device.settings);
        dfuDevice.properties = desc;

        if (dfuDevice.memoryInfo) {
          let totalSize = 0;
          for (let segment of dfuDevice.memoryInfo.segments) {
            totalSize += segment.end - segment.start;
          }
          memorySummary = `Memory: ${dfuDevice.memoryInfo.name} (${Math.round(totalSize / 1024)} KiB)`;
          let firstWritable = dfuDevice.getFirstWritableSegment();
          if (firstWritable) {
            dfuDevice.startAddress = firstWritable.start;
            document.querySelector('#dfu-start-addr').value =
              '0x' + firstWritable.start.toString(16);
            logDebug(`Default DfuSe write segment: ${hex32(firstWritable.start)}`);
          }
        }
      } else {
        dfuDevice = selected_device;
      }
    } else {
      dfuDevice = selected_device;
    }

    // Check if device is in Runtime mode (0x01) or DFU mode (0x02)
    const isRuntimeMode = selected_device.settings.alternate.interfaceProtocol === 0x01;

    // Hook up log methods
    dfuDevice.logDebug = logDebug;
    dfuDevice.logInfo = (msg) => logInfo(msg, 'dfu-write');
    dfuDevice.logWarning = (msg) => logWarning(msg, 'dfu-write');
    dfuDevice.logError = (msg) => logError(msg, 'dfu-write');
    dfuDevice.logProgress = logProgress;

    if (isRuntimeMode) {
      logWarning('AIOC is in normal mode. Restarting into Update Mode...', 'dfu');
      await dfuDevice.detach();
      logDebug('Detach command sent successfully. Rebooting...');

      // Close interface
      await dfuDevice.close();
      logDebug('DFU runtime interface closed.');

      // Wait for disconnect
      try {
        await dfuDevice.waitDisconnected(5000);
        logDebug('Device disconnected.');
      } catch (err) {
        logDebug('Timeout waiting for disconnect.');
      }

      dfuDevice = null;

      // Wait 2.5 seconds for reboot and USB enumeration
      logInfo('Waiting for Update Mode to enumerate...', 'dfu');
      await new Promise((resolve) => setTimeout(resolve, 2500));

      // Re-trigger connection!
      if (btn) btn.disabled = false;
      await connectDFU(true);
      return;
    }

    document.querySelector('#dfu-status').textContent = 'Connected';
    document.querySelector('#dfu-status').className = 'status-pill status-connected';
    if (btn) {
      btn.textContent = 'Disconnect';
      btn.disabled = false;
    }

    const deviceInfoEl = document.querySelector('#dfu-device-info');
    deviceInfoEl.textContent =
      `Device: ${dfuDevice.device_.productName || 'Unknown'}\n` +
      `Manufacturer: ${dfuDevice.device_.manufacturerName || 'Unknown'}\n` +
      `Serial: ${dfuDevice.device_.serialNumber || 'Unknown'}\n` +
      `Mode: Update Mode (USB DFU)\n` +
      (memorySummary ? `${memorySummary}\n` : '');
    deviceInfoEl.style.display = 'block';

    const connectGuideEl = document.querySelector('#dfu-connect-guide');
    if (connectGuideEl) {
      connectGuideEl.style.display = 'none';
    }

    enableDFUControls(true);
    document.querySelector('#step-select')?.classList.remove('inactive');
    const firmwareSelect = document.querySelector('#firmware-select');
    if (firmwareSelect && firmwareSelect.value !== 'custom') {
      await loadServerFirmware(firmwareSelect.value);
    }
    logSuccess('DFU Interface opened successfully.', 'dfu');
    trackPostHog('connect_device_success', {
      mode: 'dfu',
      device_name: dfuDevice.device_.productName || 'Unknown',
      manufacturer: dfuDevice.device_.manufacturerName || 'Unknown',
      serial: dfuDevice.device_.serialNumber || 'Unknown',
    });
  } catch (err) {
    const isUserCancel =
      err.name === 'NotFoundError' &&
      (err.message.includes('No device selected') || err.message.includes('requestDevice'));
    if (isUserCancel) {
      logConnectionTroubleshoot(
        'warning',
        `<p><strong>No DFU device selected.</strong> ${getOsConnectionHint('dfu')}</p>`,
        'dfu-troubleshoot-details',
        'dfu'
      );
    } else if (err.name === 'SecurityError' && isAutoRetry) {
      if (btn) {
        btn.textContent = 'Connect AIOC for Update';
        btn.disabled = false;
      }
      logHtml(
        'info',
        `<p><strong>Browser permission required.</strong></p>
         <p>Click below and select <strong>STM32 BOOTLOADER</strong> in the browser prompt to continue:</p>
         <div style="margin-top: 0.75rem;">
           <button id="btn-pair-dfu-bootloader" type="button" class="btn btn-accent">Select STM32 BOOTLOADER</button>
         </div>`,
        'dfu'
      );
      document
        .querySelector('#btn-pair-dfu-bootloader')
        ?.addEventListener('click', () => connectDFU(false, true));
      return;
    } else if (err.name === 'SecurityError') {
      logConnectionTroubleshoot(
        'error',
        `<p><strong>USB permission denied:</strong> ${escapeHtml(err.message)}</p><p>${getOsConnectionHint('dfu')}</p>`,
        'dfu-troubleshoot-details',
        'dfu'
      );
      trackException(err, { module: 'dfu', action: 'connect_dfu' });
    } else if (err.name === 'NetworkError' || /unable to claim/i.test(err.message || '')) {
      logConnectionTroubleshoot(
        'error',
        `<p><strong>Device busy:</strong> Another application (such as CHIRP, Direwolf, or ModemManager on Linux) is using the AIOC.</p>`,
        'dfu-troubleshoot-details',
        'dfu'
      );
      trackException(err, { module: 'dfu', action: 'connect_dfu' });
    } else {
      if (!err.message.includes('Timeout opening USB device')) {
        logError(`DFU Connection failed: ${err.message}`, 'dfu');
      }
      trackException(err, { module: 'dfu', action: 'connect_dfu' });
    }
    await disconnectDFU();
    if (btn) {
      btn.textContent = 'Connect AIOC for Update';
      btn.disabled = false;
    }
  }
}

async function disconnectDFU(silent = false) {
  const btn = document.querySelector('#btn-connect-dfu');
  if (btn) btn.disabled = true;

  const cleanupUI = () => {
    document.querySelector('#dfu-status').textContent = 'Disconnected';
    document.querySelector('#dfu-status').className = 'status-pill status-disconnected';
    if (btn) {
      btn.textContent = 'Connect AIOC for Update';
      btn.disabled = false;
    }
    const deviceInfoEl = document.querySelector('#dfu-device-info');
    if (deviceInfoEl) {
      deviceInfoEl.textContent = '';
      deviceInfoEl.style.display = 'none';
    }
    const connectGuideEl = document.querySelector('#dfu-connect-guide');
    if (connectGuideEl) {
      connectGuideEl.style.display = 'block';
    }
    enableDFUControls(false);
    document.querySelector('#step-select')?.classList.add('inactive');
    document.querySelector('#step-write')?.classList.add('inactive');
    expectingDisconnect = false;
    deviceDisconnectedDuringFlash = false;
    hideProgressContainerDelay(5000);
  };

  if (dfuDevice) {
    try {
      await dfuDevice.close();
      if (!silent) {
        logInfo('DFU interface closed.', 'dfu');
      } else {
        logDebug('DFU interface closed (silent).');
      }
      trackPostHog('disconnect_device', { mode: 'dfu' });
    } catch (err) {
      if (!silent) {
        logError(`Error closing DFU: ${err.message}`, 'dfu');
      } else {
        logDebug(`Error closing DFU: ${err.message} (silent)`);
      }
      trackException(err, { module: 'dfu', action: 'disconnect_dfu' });
    } finally {
      dfuDevice = null;
      cleanupUI();
    }
  } else {
    dfuDevice = null;
    cleanupUI();
  }
}

function enableDFUControls(enable) {
  const controls = document.querySelectorAll(
    '#dfu-panel input, #dfu-panel select, #dfu-panel button:not(#btn-connect-dfu):not([data-jump-tab]):not(#dfu-write-alert button):not(.troubleshoot-inline-btn)'
  );
  controls.forEach((el) => (el.disabled = !enable));

  // Also manage the drop zone visibility and input disabled state based on selection
  const firmwareSelect = document.querySelector('#firmware-select');
  const dropZone = document.querySelector('#drop-zone');
  const fileInput = document.querySelector('#dfu-file-input');
  if (enable && firmwareSelect && firmwareSelect.value === 'custom') {
    dropZone.hidden = false;
    if (fileInput) fileInput.disabled = false;
    dropZone.classList.remove('disabled');
  } else {
    dropZone.hidden = true;
    if (fileInput) fileInput.disabled = true;
    dropZone.classList.add('disabled');
  }
}

async function startDownload() {
  if (!dfuDevice) {
    logError('DFU Device not connected.', 'dfu-write');
    return;
  }
  if (!firmwareFile) {
    logError('No firmware file selected.', 'dfu-write');
    return;
  }

  hideAlert('dfu-write');
  const connectBtn = document.querySelector('#btn-connect-dfu');
  if (connectBtn) connectBtn.disabled = true;
  enableDFUControls(false);

  const firmwareSelect = document.querySelector('#firmware-select');
  const firmwareName = firmwareSelect.value === 'custom' ? 'custom_file' : firmwareSelect.value;

  try {
    logInfo('Preparing device status...', 'dfu-write');
    trackPostHog('flash_firmware_attempt', { firmware_version: firmwareName });
    let status = await dfuDevice.getStatus();
    if (status.state === dfu.dfuERROR) {
      await dfuDevice.clearStatus();
    }

    logInfo('Writing firmware to device...', 'dfu-write');
    if (progressHideTimeout) {
      clearTimeout(progressHideTimeout);
      progressHideTimeout = null;
    }
    const container = document.querySelector('#dfu-progress-container');
    if (container) container.style.display = 'block';
    const statusEl = document.querySelector('#dfu-progress-status');
    if (statusEl) {
      statusEl.style.display = 'block';
      statusEl.innerHTML = 'Initializing write...';
    }
    const progressEl = document.querySelector('#dfu-progress');
    if (progressEl) progressEl.value = 0;

    const startTime = performance.now();
    expectingDisconnect = true;
    deviceDisconnectedDuringFlash = false;
    await dfuDevice.do_download(dfuTransferSize, firmwareFile, dfuManifestationTolerant);
    const duration = ((performance.now() - startTime) / 1000).toFixed(1);

    trackPostHog('flash_firmware_success', {
      firmware_version: firmwareName,
      duration_seconds: parseFloat(duration),
    });
    trackGA('flash_firmware_success', {
      firmware_version: firmwareName,
      duration_seconds: parseFloat(duration),
    });

    // Wait for disconnect or reset
    logInfo('Waiting for device reset...', 'dfu-write');
    try {
      if (deviceDisconnectedDuringFlash) {
        await disconnectDFU(true);
      } else if (dfuDevice) {
        await dfuDevice.waitDisconnected(5000);
        await disconnectDFU(true);
      } else {
        await disconnectDFU(true);
      }
    } catch (err) {
      logWarning('Timeout waiting for device disconnect. Connection will be closed.', 'dfu-write');
      await disconnectDFU(true);
    }

    const successMsg = `
      <div><strong>Success!</strong> Firmware written and your AIOC has rebooted into normal USB mode.</div>
      <div class="post-flash-actions">
        <button type="button" class="btn btn-primary" data-jump-tab="tab-config">Configure AIOC &rarr;</button>
        <button type="button" class="btn btn-secondary" data-jump-tab="tab-test">Test Interface &rarr;</button>
      </div>
      <ul class="post-flash-notes">
        <li><strong>K1 Plug Seating:</strong> Push the dual-pin K1 connector firmly into your HT until fully seated—a loose plug is the most common cause of stuck PTT or missing RX audio.</li>
        <li><strong>Volume &amp; Squelch:</strong> Start HT volume around 50–70%. Set squelch low or open for packet/APRS (Direwolf, VARA FM); use normal squelch for voice.</li>
        <li><strong>Direwolf / VARA FM / APRS:</strong> Apply the <em>Soundcard / Direwolf / VARA</em> preset in Configure AIOC, select the AIOC USB audio device, and use CM108 / HID (or VOX with VPTT) for PTT.</li>
        <li><strong>CHIRP:</strong> Select the AIOC USB serial port (COM / ttyACM); no special PTT preset is needed for programming.</li>
      </ul>
      <div class="post-flash-footer">Need a 3D-printed case or extension cable for your HT setup? Browse <a href="https://na6d.com/collections/accessories" target="_blank" rel="noopener noreferrer">NA6D Accessories</a>.</div>
    `;
    logSuccessHtml(successMsg, 'dfu-write');
  } catch (err) {
    logError(`Write failed: ${err}`, 'dfu-write');
    trackException(err, { module: 'dfu', action: 'flash', firmware_version: firmwareName });
  } finally {
    expectingDisconnect = false;
    if (connectBtn) connectBtn.disabled = false;
    enableDFUControls(Boolean(dfuDevice));
    hideProgressContainerDelay(5000);
  }
}

async function startUpload() {
  if (!dfuDevice) {
    logError('DFU Device not connected.', 'dfu-write');
    return;
  }

  hideAlert('dfu-write');
  const connectBtn = document.querySelector('#btn-connect-dfu');
  if (connectBtn) connectBtn.disabled = true;
  enableDFUControls(false);

  try {
    const sizeField = document.querySelector('#dfu-upload-size');
    const maxSize = parseInt(sizeField.value) || 1024 * 128; // Default 128KiB

    logInfo(`Reading ${maxSize} bytes from device...`, 'dfu-write');
    trackPostHog('backup_firmware_attempt', { max_size: maxSize });
    if (progressHideTimeout) {
      clearTimeout(progressHideTimeout);
      progressHideTimeout = null;
    }
    const container = document.querySelector('#dfu-progress-container');
    if (container) container.style.display = 'block';
    const statusEl = document.querySelector('#dfu-progress-status');
    if (statusEl) {
      statusEl.style.display = 'block';
      statusEl.innerHTML = 'Initializing backup...';
    }
    const progressEl = document.querySelector('#dfu-progress');
    if (progressEl) progressEl.value = 0;

    let status = await dfuDevice.getStatus();
    if (status.state === dfu.dfuERROR) {
      await dfuDevice.clearStatus();
    }

    const startTime = performance.now();
    const blob = await dfuDevice.do_upload(dfuTransferSize, maxSize);
    const duration = ((performance.now() - startTime) / 1000).toFixed(1);

    logSuccess(`Firmware backup saved in ${duration} seconds.`, 'dfu-write');
    saveAs(blob, 'aioc_firmware_backup.bin');
    trackPostHog('backup_firmware_success', {
      duration_seconds: parseFloat(duration),
      file_size: blob.size,
    });
  } catch (err) {
    logError(`Backup failed: ${err}`, 'dfu-write');
    trackException(err, { module: 'dfu', action: 'backup' });
  } finally {
    if (connectBtn) connectBtn.disabled = false;
    enableDFUControls(Boolean(dfuDevice));
    hideProgressContainerDelay(5000);
  }
}

async function leaveDFUMode() {
  if (!dfuDevice) {
    logError('DFU Device not connected.', 'dfu-write');
    return;
  }

  hideAlert('dfu-write');
  const connectBtn = document.querySelector('#btn-connect-dfu');
  if (connectBtn) connectBtn.disabled = true;
  enableDFUControls(false);

  try {
    logInfo('Exiting Update Mode and rebooting the AIOC...', 'dfu-write');
    trackPostHog('leave_dfu_attempt');

    let startAddress = dfuDevice.startAddress;
    if (isNaN(startAddress)) {
      if (
        dfuDevice.memoryInfo &&
        dfuDevice.memoryInfo.segments &&
        dfuDevice.memoryInfo.segments.length > 0
      ) {
        let firstWritable = dfuDevice.getFirstWritableSegment();
        startAddress = firstWritable ? firstWritable.start : dfuDevice.memoryInfo.segments[0].start;
      } else {
        startAddress = 0x08000000;
      }
    }

    let status = await dfuDevice.getStatus();
    if (status.state === dfu.dfuERROR) {
      await dfuDevice.clearStatus();
    }

    expectingDisconnect = true;
    deviceDisconnectedDuringFlash = false;

    if (dfuDevice instanceof dfuse.Device) {
      logDebug(`Sending Go command (SET_ADDRESS 0x${startAddress.toString(16)})...`);
      await dfuDevice.dfuseCommand(dfuse.SET_ADDRESS, startAddress, 4);
      logDebug('Sending 0-length block to trigger manifestation...');
      await dfuDevice.download(new ArrayBuffer(), 0);

      try {
        await dfuDevice.poll_until((state) => state == dfu.dfuMANIFEST);
      } catch (error) {
        logDebug('Manifestation polling finished/error: ' + error);
      }
    } else {
      logDebug('Sending empty download block to trigger manifestation...');
      await dfuDevice.download(new ArrayBuffer(), 0);

      try {
        await dfuDevice.poll_until(
          (state) => state == dfu.dfuMANIFEST || state == dfu.dfuMANIFEST_WAIT_RESET
        );
      } catch (error) {
        logDebug('Manifestation polling finished/error: ' + error);
      }
    }

    logDebug('Triggering USB reset...');
    try {
      await dfuDevice.device_.reset();
    } catch (error) {
      logDebug('Ignored reset error during exit: ' + error);
    }

    logSuccess(
      'Exit command sent successfully. Device should reboot into normal mode.',
      'dfu-write'
    );
    trackPostHog('leave_dfu_success');

    // Wait for disconnect
    try {
      if (deviceDisconnectedDuringFlash) {
        logSuccess('Device disconnected.', 'dfu-write');
        await disconnectDFU();
      } else {
        await dfuDevice.waitDisconnected(2500);
        logSuccess('Device disconnected.', 'dfu-write');
        await disconnectDFU();
      }
    } catch (err) {
      logWarning('Timeout waiting for device disconnect. Connection will be closed.', 'dfu-write');
      await disconnectDFU();
    }
  } catch (err) {
    logError(`Failed to exit Update Mode: ${err.message}`, 'dfu-write');
    trackException(err, { module: 'dfu', action: 'leave_dfu' });
    expectingDisconnect = false;
    if (connectBtn) connectBtn.disabled = false;
    enableDFUControls(Boolean(dfuDevice));
  }
}

/* ==========================================================================
   Main Event Listeners & Bootstrapping
   ========================================================================== */

function loadAiocManifest() {
  const firmwareSelect = document.querySelector('#firmware-select');
  const manifestEl = document.getElementById('aioc-manifest');
  if (!firmwareSelect || !manifestEl) return;

  try {
    const entries = JSON.parse(manifestEl.textContent || '[]');
    if (!Array.isArray(entries) || entries.length === 0) return;

    const nextNotes = { custom: CUSTOM_RELEASE_NOTES };
    let recommendedFile = entries[0].file;

    for (const entry of entries) {
      if (entry.recommended) {
        recommendedFile = entry.file;
      }

      nextNotes[entry.file] = {
        version: entry.tag,
        date: entry.date || '',
        highlights: Array.isArray(entry.highlights) ? entry.highlights : [],
        releaseUrl: entry.releaseUrl || '',
        sha256: entry.sha256 || '',
        size: entry.size || 0,
      };
    }

    defaultFirmwareFile = recommendedFile;
    firmwareSelect.value = recommendedFile;
    firmwareReleaseNotesMap = nextNotes;
  } catch (err) {
    console.warn('Failed to parse embedded AIOC manifest:', err);
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  initOsTabs();
  attachCopyButtons();

  // Log and register version/commit info
  const versionMeta = document.querySelector('meta[name="version"]');
  const commitHash = versionMeta ? versionMeta.content : 'unknown';
  console.log(`[Version] NA6D Flash Web App loaded. Git commit: ${commitHash}`);

  if (typeof posthog !== 'undefined' && typeof posthog.register === 'function') {
    posthog.register({ app_version: commitHash });
  }

  // 1. Browser capability checks
  const isFirefox = /Firefox\//i.test(navigator.userAgent);
  const webusbSupported = typeof navigator.usb !== 'undefined' && !isFirefox;
  const webhidSupported = typeof navigator.hid !== 'undefined' && !isFirefox;

  trackPostHog('app_load', {
    webusb_supported: webusbSupported,
    webhid_supported: webhidSupported,
    app_version: commitHash,
  });

  if (!webusbSupported) {
    const dfuWarning = document.querySelector('#dfu-browser-warning');
    if (dfuWarning) {
      dfuWarning.hidden = false;
    }
    logError('WebUSB not supported in this browser. Flashing features will be unavailable.', 'dfu');
    const btnConnectDfu = document.querySelector('#btn-connect-dfu');
    if (btnConnectDfu) {
      btnConnectDfu.disabled = true;
    }
  } else {
    console.log('[DFU] WebUSB interface loaded. Flasher is compatible.');
  }

  if (!webhidSupported) {
    const hidWarning = document.querySelector('#hid-browser-warning');
    if (hidWarning) {
      hidWarning.hidden = false;
    }
    logError(
      'WebHID not supported in this browser. Configuration features will be unavailable.',
      'hid'
    );
    const btnConnectHid = document.querySelector('#btn-connect-hid');
    if (btnConnectHid) {
      btnConnectHid.disabled = true;
    }
  } else {
    console.log('[DFU] WebHID interface loaded. Configurator is compatible.');
  }

  // 2. Tab switching logic
  const tabs = document.querySelectorAll('.tab-btn');
  const panels = document.querySelectorAll('.panel');

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-jump-tab]');
    if (!btn) return;
    document.getElementById(btn.dataset.jumpTab)?.click();
  });

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
        t.setAttribute('tabindex', '-1');
      });
      panels.forEach((p) => p.classList.remove('active'));

      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
      tab.setAttribute('tabindex', '0');
      const targetPanelId = tab.dataset.tab;
      document.querySelector(`#${targetPanelId}`).classList.add('active');

      const grid = document.querySelector('.layout-grid');
      if (grid) {
        if (targetPanelId === 'test-panel') {
          grid.classList.add('layout-wide');
        } else {
          grid.classList.remove('layout-wide');
        }
      }

      currentModule =
        targetPanelId === 'hid-panel' ? 'hid' : targetPanelId === 'test-panel' ? 'test' : 'dfu';
      logDebug(`Switched to tab: ${targetPanelId}`);

      // Update URL hash without adding multiple duplicate items to history stack
      let newHash = '#flash';
      if (targetPanelId === 'hid-panel') {
        newHash = '#config';
      } else if (targetPanelId === 'test-panel') {
        newHash = '#test';
      }

      if (window.location.hash !== newHash) {
        history.replaceState(null, null, newHash);
      }
    });

    tab.addEventListener('keydown', (e) => {
      let nextIndex = null;
      if (e.key === 'ArrowRight') {
        nextIndex = (index + 1) % tabs.length;
      } else if (e.key === 'ArrowLeft') {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabs.length - 1;
      }
      if (nextIndex !== null) {
        e.preventDefault();
        tabs[nextIndex].focus();
        tabs[nextIndex].click();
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

  // Handle hash routing
  function handleHashRouting() {
    const hash = window.location.hash;
    if (hash === '#config' || hash === '#hid-panel') {
      const tabConfig = document.querySelector('#tab-config');
      if (tabConfig && !tabConfig.classList.contains('active')) {
        tabConfig.click();
      }
    } else if (hash === '#test' || hash === '#test-panel') {
      const tabTest = document.querySelector('#tab-test');
      if (tabTest && !tabTest.classList.contains('active')) {
        tabTest.click();
      }
    } else if (hash === '#flash' || hash === '#dfu-panel') {
      const tabFlash = document.querySelector('#tab-flash');
      if (tabFlash && !tabFlash.classList.contains('active')) {
        tabFlash.click();
      }
    }
  }

  // Listen for hash change (for back/forward browser navigation)
  window.addEventListener('hashchange', handleHashRouting);

  // Initial check on load
  handleHashRouting();

  // Load firmware manifest before applying URL parameters
  loadAiocManifest();

  // Initialize offline defaults & enable offline editing controls
  applyUISettings(AIOC_FACTORY_DEFAULTS);
  enableHIDControls(false);

  // Apply URL parameters if present
  if (hasAiocConfigUrlParameters()) {
    applyUrlParameters();
    hasOfflineEdits = true;
    checkMatchingPreset();
  } else if (window.location.search) {
    applyUrlParameters();
    checkMatchingPreset();
  } else {
    checkMatchingPreset();
  }

  // 3. WebHID configuration buttons
  document.querySelector('#btn-connect-hid').addEventListener('click', () => {
    if (hidDevice) {
      if (hasUnsavedAiocChanges()) {
        const confirmed = confirm(
          'You have unsaved changes that have not been sent to the AIOC. Disconnect anyway?'
        );
        if (!confirmed) return;
      }
      disconnectHID();
      hideAlert('hid');
    } else {
      connectHID();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (hasUnsavedAiocChanges()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  document.querySelector('#btn-read-settings').addEventListener('click', () => {
    if (
      hasUnsavedAiocChanges() &&
      !confirm(
        'You have unsaved changes that have not been saved to the AIOC. Reload settings from the AIOC and discard your changes?'
      )
    ) {
      return;
    }
    readAllSettings(true);
  });
  document
    .querySelector('#btn-write-settings')
    .addEventListener('click', () => writeAllSettings(false));
  document
    .querySelector('#btn-save-settings')
    .addEventListener('click', () => writeAllSettings(true));
  document.querySelector('#btn-load-defaults').addEventListener('click', loadDefaults);
  document.querySelector('#btn-reboot-hid').addEventListener('click', rebootDevice);

  function getAiocDiagnosticReport() {
    const val = (sel) => document.querySelector(sel)?.value ?? 'N/A';
    const checked = (sel) => Boolean(document.querySelector(sel)?.checked);
    const formatHexId = (num) =>
      typeof num === 'number' ? `0x${num.toString(16).padStart(4, '0')}` : 'N/A';

    return buildDiagnosticReport({
      title: 'NA6D AIOC Diagnostic Report',
      sections: [
        {
          heading: 'Device Connection',
          fields: [
            ['HID Connected', hidDevice ? 'Yes' : 'No'],
            ['HID Product', hidDevice?.productName || 'N/A'],
            [
              'HID VID:PID',
              hidDevice
                ? `${formatHexId(hidDevice.vendorId)}:${formatHexId(hidDevice.productId)}`
                : 'N/A',
            ],
            ['DFU Connected', dfuDevice ? 'Yes' : 'No'],
            ['DFU Product', dfuDevice?.device_?.productName || 'N/A'],
            ['DFU Memory', dfuDevice?.memorySummary || 'N/A'],
            ['Selected Firmware', val('#firmware-select')],
            [
              'Unsaved Settings',
              String(
                hidDevice
                  ? !areSettingsEqual(collectUISettings(), appliedSettings)
                  : hasOfflineEdits
              ),
            ],
          ],
        },
        {
          heading: 'Current Settings Snapshot',
          fields: [
            ['USB VID:PID', `${val('#usb-vid')}:${val('#usb-pid')}`],
            ['PTT1 Source', val('#ptt1-source')],
            ['PTT2 Source', val('#ptt2-source')],
            ['RX Audio Gain', val('#audio-rx-gain')],
            ['TX Audio Boost', val('#audio-tx-boost')],
            ['Virtual Button Mode', val('#vbtn-mode')],
            ['Foxhunt Enabled', String(checked('#fox-enabled'))],
          ],
        },
        {
          heading: 'Recent Activity Log',
          code: diagLogHistory.join('\n'),
        },
      ],
    });
  }

  attachDiagnosticCopyButton(
    document.querySelector('#btn-copy-diag-aioc'),
    getAiocDiagnosticReport,
    {
      deviceType: 'aioc',
      onSuccess: () =>
        showSettingsStatus(
          'success',
          'Diagnostic report copied. Paste it into na6d.com/pages/contact.'
        ),
      onError: (err) =>
        showSettingsStatus('error', `Failed to copy diagnostic report: ${err.message}`),
    }
  );
  attachDiagnosticCopyButton(
    document.querySelector('#btn-copy-diag-aioc-dfu'),
    getAiocDiagnosticReport,
    {
      deviceType: 'aioc_dfu',
      onSuccess: () =>
        log('success', 'Diagnostic report copied. Paste it into na6d.com/pages/contact.', 'dfu'),
    }
  );

  document.querySelector('#btn-share-link').addEventListener('click', () => {
    const url = generateShareableLink();
    copyToClipboard(url)
      .then(() => {
        // Visual feedback
        const btn = document.querySelector('#btn-share-link');
        const originalText = btn.textContent;
        btn.textContent = 'Copied to Clipboard! ✓';
        btn.classList.add('btn-accent');
        btn.classList.remove('btn-primary');

        setTimeout(() => {
          btn.textContent = originalText;
          btn.classList.remove('btn-accent');
          btn.classList.add('btn-primary');
        }, 2000);

        showSettingsStatus('success', 'Shareable configuration link copied to clipboard.');
        trackPostHog('copy_shareable_link');
      })
      .catch((err) => {
        showSettingsStatus('error', `Failed to copy link: ${err.message}`);
        trackException(err, { module: 'hid', action: 'copy_shareable_link' });
      });
  });

  // Device Presets & Configuration View Helpers
  function setActivePreset(buttonId) {
    document.querySelectorAll('.btn-preset').forEach((btn) => {
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
    });
    if (buttonId) {
      const el = document.querySelector(buttonId);
      if (el) {
        el.classList.add('active');
        el.setAttribute('aria-pressed', 'true');
      }
    }
  }

  function setConfigDetailsOpen(open) {
    document.querySelectorAll('#hid-panel details').forEach((el) => {
      el.open = open;
    });
  }

  function clearActivePresets() {
    document.querySelectorAll('.btn-preset').forEach((btn) => {
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
    });
  }

  function applyBaseDefaults() {
    // Clear all checkboxes
    document
      .querySelectorAll("input[id^='ptt1-'], input[id^='ptt2-']")
      .forEach((el) => (el.checked = false));
    // Reset inputs to clean system defaults
    document.querySelector('#audio-rx-gain').value = '0';
    document.querySelector('#audio-tx-boost').checked = false;
    document.querySelector('#vcos-level').value = '256';
    document.querySelector('#vcos-timeout').value = '3200';
    document.querySelector('#vptt-level').value = '16';
    document.querySelector('#vptt-timeout').value = '320';
    document.querySelector('#fox-volume').value = '32768';
    document.querySelector('#fox-wpm').value = '20';
    document.querySelector('#fox-interval').value = '0';
    document.querySelector('#fox-message').value = '';
    document.querySelector('#usb-vid').value = '0x1209';
    document.querySelector('#usb-pid').value = '0x7388';
  }

  // Register presets event listeners
  document.querySelector('#preset-defaults').addEventListener('click', () => {
    applyBaseDefaults();
    document.querySelector('#ptt1-cm108gpio3').checked = true;
    document.querySelector('#ptt1-serialdtrnrts').checked = true;
    document.querySelector('#ptt2-cm108gpio4').checked = true;

    setConfigDetailsOpen(false);
    setActivePreset('#preset-defaults');
    logInfo('Applied preset: Default HID Configuration', 'hid');

    updateSettingsStatus(true);
  });

  document.querySelector('#preset-chirp').addEventListener('click', () => {
    applyBaseDefaults();
    // CHIRP typically uses Serial RTS/DTR
    document.querySelector('#ptt1-serialrts').checked = true;
    document.querySelector('#ptt1-serialdtr').checked = true;

    setConfigDetailsOpen(false);
    setActivePreset('#preset-chirp');
    logInfo('Applied preset: CHIRP Programming (RTS & DTR)', 'hid');

    updateSettingsStatus(true);
  });

  document.querySelector('#preset-soundcard').addEventListener('click', () => {
    applyBaseDefaults();
    // Soundcard modes typically trigger via CM108 GPIO 1
    document.querySelector('#ptt1-cm108gpio1').checked = true;

    setConfigDetailsOpen(false);
    setActivePreset('#preset-soundcard');
    logInfo('Applied preset: Soundcard Digital Modes (CM108 GPIO 1)', 'hid');

    updateSettingsStatus(true);
  });

  document.querySelector('#preset-asl').addEventListener('click', () => {
    applyBaseDefaults();
    // AllStarLink (CM108 Emulation) preset
    document.querySelector('#ptt1-cm108gpio3').checked = true;
    document.querySelector('#ptt1-serialdtrnrts').checked = true;
    document.querySelector('#ptt2-cm108gpio4').checked = true;
    document.querySelector('#vcos-timeout').value = '1500';
    document.querySelector('#usb-vid').value = '0x0D8C';
    document.querySelector('#usb-pid').value = '0x000C';

    setConfigDetailsOpen(false);
    setActivePreset('#preset-asl');
    logInfo(
      'Applied AllStarLink (CM108 Emulation) preset (USB VID/PID 0x0D8C:0x000C). Save to Flash to persist.',
      'hid'
    );

    updateSettingsStatus(true);
  });

  document.querySelector('#preset-custom').addEventListener('click', () => {
    setConfigDetailsOpen(true);
    setActivePreset('#preset-custom');
    logInfo('Custom Mode: Expanded all configuration sections.', 'hid');
  });

  aiocSectionTracker =
    typeof createSectionDirtyTracker === 'function'
      ? createSectionDirtyTracker('#hid-panel')
      : null;
  aiocSectionTracker?.snapshot();
  aiocStickyBar =
    typeof createStickySaveBar === 'function'
      ? createStickySaveBar({
          barId: 'aioc-sticky-save-bar',
          targetPanelSelector: '#aioc-actions-panel',
          saveButtonId: 'btn-save-settings',
        })
      : null;

  // Clear active presets on any manual config changes
  document.querySelectorAll('#hid-panel input, #hid-panel select').forEach((input) => {
    const markDirty = () => {
      if (!hidDevice) hasOfflineEdits = true;
      clearActivePresets();
      updateSettingsStatus();
    };
    input.addEventListener('input', markDirty);
    input.addEventListener('change', markDirty);
  });

  // Morse code message input sanitization and auto-uppercase
  const foxMsgInput = document.querySelector('#fox-message');
  if (foxMsgInput) {
    foxMsgInput.addEventListener('input', (e) => {
      let val = e.target.value.toUpperCase();
      // Retain letters, digits, spaces, slashes, periods, and dashes
      val = val.replace(/[^A-Z0-9\s/.-]/g, '');
      if (e.target.value !== val) {
        e.target.value = val;
      }
    });
  }

  // 4. WebUSB DFU Flashing buttons
  document.querySelector('#btn-connect-dfu').addEventListener('click', () => {
    if (dfuDevice) {
      disconnectDFU();
      hideAlert('dfu');
    } else {
      connectDFU();
    }
  });

  // Handle DFU parameter changes
  document.querySelector('#dfu-xfer-size').addEventListener('change', (e) => {
    dfuTransferSize = parseInt(e.target.value) || 1024;
  });
  document.querySelector('#dfu-start-addr').addEventListener('change', (e) => {
    if (dfuDevice && !isNaN(parseInt(e.target.value, 16))) {
      dfuDevice.startAddress = parseInt(e.target.value, 16);
    }
  });

  // Handle File Drop / Select
  const fileInput = document.querySelector('#dfu-file-input');
  const dropZoneEl = document.querySelector('#drop-zone');

  function loadCustomFirmwareFile(file) {
    firmwareFile = null;
    document.querySelector('#step-write')?.classList.add('inactive');
    const fileInfoEl = document.querySelector('#file-info');
    const resetPrompt = 'Drag & drop your firmware file or click to browse';

    if (!file) {
      if (fileInfoEl) fileInfoEl.textContent = resetPrompt;
      return;
    }

    if (!/\.bin$/i.test(file.name)) {
      logError(`Invalid file "${file.name}". Please select a .bin firmware file.`, 'dfu');
      if (fileInfoEl) fileInfoEl.textContent = resetPrompt;
      if (fileInput) fileInput.value = '';
      return;
    }

    if (file.size === 0 || file.size > 256 * 1024) {
      logError(
        file.size === 0
          ? `Selected file "${file.name}" is empty (0 bytes).`
          : `Selected file "${file.name}" (${niceSize(file.size)}) exceeds maximum AIOC flash size (256 KB).`,
        'dfu'
      );
      if (fileInfoEl) fileInfoEl.textContent = resetPrompt;
      if (fileInput) fileInput.value = '';
      return;
    }

    if (fileInfoEl) {
      fileInfoEl.textContent = `Selected: ${file.name} (${niceSize(file.size)})`;
    }

    trackPostHog('upload_custom_firmware', {
      file_name: file.name,
      file_size: file.size,
    });

    const reader = new FileReader();
    reader.onload = () => {
      firmwareFile = reader.result;
      logInfo(`Firmware file loaded: ${file.name} (${file.size} bytes)`, 'dfu');
      document.querySelector('#step-write')?.classList.remove('inactive');
    };
    reader.readAsArrayBuffer(file);
  }

  fileInput.addEventListener('change', () => {
    loadCustomFirmwareFile(fileInput.files.length > 0 ? fileInput.files[0] : null);
  });

  if (dropZoneEl) {
    dropZoneEl.addEventListener('dragover', (e) => {
      if (dropZoneEl.classList.contains('disabled')) return;
      e.preventDefault();
      dropZoneEl.style.borderStyle = 'solid';
    });
    dropZoneEl.addEventListener('dragleave', () => {
      dropZoneEl.style.borderStyle = '';
    });
    dropZoneEl.addEventListener('drop', (e) => {
      if (dropZoneEl.classList.contains('disabled')) return;
      e.preventDefault();
      dropZoneEl.style.borderStyle = '';
      if (e.dataTransfer?.files?.length > 0) {
        loadCustomFirmwareFile(e.dataTransfer.files[0]);
      }
    });
  }

  document.querySelector('#btn-flash').addEventListener('click', startDownload);
  document.querySelector('#btn-upload').addEventListener('click', startUpload);
  document.querySelector('#btn-leave-dfu').addEventListener('click', leaveDFUMode);

  function updateReleaseNotes(value) {
    const notesContainer = document.querySelector('#firmware-release-notes');
    if (!notesContainer) return;

    const notes = firmwareReleaseNotesMap[value];
    if (!notes) {
      notesContainer.style.display = 'none';
      return;
    }

    const highlights = [...notes.highlights];
    if (highlights.length === 0 && notes.releaseUrl) {
      highlights.push(
        `See full changelog on <a href="${notes.releaseUrl}" target="_blank" rel="noopener noreferrer">GitHub</a>.`
      );
    }

    const highlightsHtml = highlights.map((highlight) => `<li>${highlight}</li>`).join('');
    const metaHtml =
      typeof renderReleaseMetaHtml === 'function'
        ? renderReleaseMetaHtml(notes.sha256, notes.size)
        : '';

    notesContainer.innerHTML = `
      <div class="release-notes-header">
        <span class="release-notes-version">${notes.version}</span>
        <span class="release-notes-date">${notes.date}</span>
      </div>
      <ul class="release-notes-list">
        ${highlightsHtml}
      </ul>
      ${metaHtml}
    `;

    notesContainer.style.display = 'block';

    // Trigger transition
    notesContainer.classList.remove('updated');
    void notesContainer.offsetWidth; // Force layout reflow
    notesContainer.classList.add('updated');
  }

  // Handle Firmware selection changes
  const firmwareSelect = document.querySelector('#firmware-select');
  const dropZone = document.querySelector('#drop-zone');

  firmwareSelect.addEventListener('change', async () => {
    firmwareFile = null;
    if (fileInput) fileInput.value = '';
    document.querySelector('#step-write')?.classList.add('inactive');

    trackPostHog('select_firmware_version', { firmware_version: firmwareSelect.value });

    updateReleaseNotes(firmwareSelect.value);

    if (firmwareSelect.value === 'custom') {
      dropZone.hidden = false;
      if (fileInput) fileInput.disabled = false;
      dropZone.classList.remove('disabled');
      document.querySelector('#file-info').textContent =
        'Drag & drop your firmware file or click to browse';
    } else {
      dropZone.hidden = true;
      if (fileInput) fileInput.disabled = true;
      dropZone.classList.add('disabled');
      if (dfuDevice) {
        await loadServerFirmware(firmwareSelect.value);
      }
    }
  });

  // Initialize release notes
  if (firmwareSelect) {
    updateReleaseNotes(firmwareSelect.value);
  }

  // 5. Console clearing (Removed since event log console panel was removed)

  // WebUSB disconnect event
  navigator.usb?.addEventListener('disconnect', (event) => {
    if (dfuDevice) {
      const isMatch =
        dfuDevice.device_ === event.device ||
        (dfuDevice.device_.vendorId === event.device.vendorId &&
          dfuDevice.device_.productId === event.device.productId &&
          dfuDevice.device_.serialNumber === event.device.serialNumber);
      if (isMatch) {
        if (expectingDisconnect) {
          deviceDisconnectedDuringFlash = true;
        } else {
          logWarning('DFU device disconnected unexpectedly.', 'dfu');
          disconnectDFU();
        }
      }
    }
  });

  // WebHID disconnect event
  navigator.hid?.addEventListener('disconnect', (event) => {
    if (hidDevice && event.device === hidDevice) {
      logWarning('AIOC HID device disconnected.', 'hid');
      disconnectHID();
    }
  });
});
