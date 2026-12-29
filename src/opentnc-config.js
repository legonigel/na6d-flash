// OpenTNC Web Configurator Logic
// Communicates with OpenTNC over Web Serial using OpenTncSerialClient.
/* global OpenTncSerialClient, getSharedOpenTncClient, copyToClipboard, trackPostHog, trackException */

(() => {
  const client = getSharedOpenTncClient();

  let loadedState = null;
  let sectionTracker = null;
  let stickySaveBar = null;
  let loadedStats = [];
  let lastDisplayOutput = '';
  let factoryDefaultsState = null;
  let hasOfflineEdits = false;
  let g3ruhSupported = true;
  let il2pSupported = true;
  let autorunSupported = true;
  let xidSupported = true;
  let kissUsesNowSyntax = false; // true for V8+ "KISS (off|on|now)", false for legacy "KISS (on|off|auto)"
  let ramOnlyApplied = false;
  let isBusy = false;
  let activePresetKey = null;

  const PRESETS = {
    kiss: {
      label: 'Generic KISS TNC (1200)',
      values: {
        kiss: 'auto',
        ekiss: 'Off',
        digipeat: false,
        aprsdigipeatmode: 'Off',
        conok: false,
        monitor: false,
        baud: '1200',
        modulator: '1',
        demodulator: '4',
        txdelay: 40,
        txtail: 0,
        persist: 63,
        slottime: 10,
        fx25encoding: 'Automatic',
        fx25connection: 'OPportunistic',
      },
    },
    packet: {
      label: 'Connected Packet / BBS',
      values: {
        kiss: 'off',
        ekiss: 'Off',
        digipeat: false,
        aprsdigipeatmode: 'Off',
        conok: true,
        conmode: 'convers',
        baud: '1200',
        modulator: '1',
        demodulator: '4',
        ax25version: '2.0',
        paclen: 256,
        maxframe: 2,
        maxxframe: 2,
        frack: 6,
        resptime: 5,
        retry: 9,
        txdelay: 40,
        txtail: 0,
        persist: 63,
        slottime: 10,
        fx25encoding: 'Automatic',
        fx25connection: 'OPportunistic',
        compressionMode: 'Auto',
      },
    },
    'aprs-digi': {
      label: 'APRS Digipeater',
      values: {
        kiss: 'off',
        ekiss: 'Off',
        unproto: 'APRS',
        digipeat: true,
        aprsdigipeatmode: 'WIDE1-1',
        conok: false,
        baud: '1200',
        modulator: '1',
        demodulator: '4',
        txdelay: 30,
        txtail: 0,
        persist: 63,
        slottime: 10,
        fx25encoding: 'Off',
        fx25connection: 'OFf',
      },
    },
    g3ruh: {
      label: '9600-Baud G3RUH',
      values: {
        kiss: 'auto',
        ekiss: 'Off',
        baud: '9600',
        modulator: '2',
        demodulator: '5',
        pulse: 'sinc',
        txeqMode: 'Flat',
        txdelay: 20,
        txtail: 0,
        persist: 63,
        slottime: 10,
      },
    },
  };

  // Simple 1:1 parameter descriptors (key -> DOM id, OpenTNC command, type)
  const SIMPLE_FIELDS = [
    { key: 'mycall', id: 'cfg-mycall', cmd: 'MYcall', type: 'callsign' },
    { key: 'unproto', id: 'cfg-unproto', cmd: 'UNproto', type: 'callsign' },
    { key: 'kiss', id: 'cfg-kiss', cmd: 'KISS', type: 'select' },
    {
      key: 'aprsdigipeatmode',
      id: 'cfg-aprsdigipeatmode',
      cmd: 'APRSDigipeatmode',
      type: 'select',
    },
    { key: 'conok', id: 'cfg-conok', cmd: 'CONOk', type: 'bool' },
    { key: 'digipeat', id: 'cfg-digipeat', cmd: 'DIGIpeat', type: 'bool' },
    { key: 'monitor', id: 'cfg-monitor', cmd: 'Monitor', type: 'bool' },

    { key: 'txdelay', id: 'cfg-txdelay', cmd: 'TXDelay', type: 'int', min: 0, max: 120 },
    { key: 'txtail', id: 'cfg-txtail', cmd: 'TXTail', type: 'int', min: 0, max: 120 },
    { key: 'persist', id: 'cfg-persist', cmd: 'PERsist', type: 'int', min: 0, max: 255 },
    { key: 'slottime', id: 'cfg-slottime', cmd: 'SLottime', type: 'int', min: 0, max: 255 },
    { key: 'carrierdetect', id: 'cfg-carrierdetect', cmd: 'CARrierdetect', type: 'select' },
    {
      key: 'audiocarrier',
      id: 'cfg-audiocarrier',
      cmd: 'AUDIOcarrier',
      type: 'int',
      min: 0,
      max: 32767,
    },

    { key: 'baud', id: 'cfg-baud', cmd: 'BAUD', type: 'select', g3ruh: true },
    { key: 'modulator', id: 'cfg-modulator', cmd: 'MODUlator', type: 'select' },
    { key: 'demodulator', id: 'cfg-demodulator', cmd: 'DEMODUlator', type: 'select' },
    { key: 'pulse', id: 'cfg-pulse', cmd: 'PULSE', type: 'select', g3ruh: true },

    { key: 'ax25version', id: 'cfg-ax25version', cmd: 'AX25Version', type: 'select' },
    { key: 'xid', id: 'cfg-xid', cmd: 'XID', type: 'select', xid: true },
    { key: 'paclen', id: 'cfg-paclen', cmd: 'Paclen', type: 'int', min: 32, max: 256 },
    { key: 'maxframe', id: 'cfg-maxframe', cmd: 'MAXframe', type: 'int', min: 1, max: 4 },
    { key: 'maxxframe', id: 'cfg-maxxframe', cmd: 'MAXXframe', type: 'int', min: 1, max: 7 },
    { key: 'frack', id: 'cfg-frack', cmd: 'FRack', type: 'int', min: 1, max: 15 },
    { key: 'resptime', id: 'cfg-resptime', cmd: 'RESptime', type: 'int', min: 1, max: 20 },
    { key: 'retry', id: 'cfg-retry', cmd: 'RETry', type: 'int', min: 1, max: 20 },
    { key: 'check', id: 'cfg-check', cmd: 'CHeck', type: 'int', min: 0, max: 250 },
    { key: 'fx25encoding', id: 'cfg-fx25encoding', cmd: 'FX25Encoding', type: 'select' },
    { key: 'fx25connection', id: 'cfg-fx25connection', cmd: 'FX25Connection', type: 'select' },
    { key: 'il2p', id: 'cfg-il2p', cmd: 'IL2P', type: 'select', il2p: true },
    { key: 'il2pcrc', id: 'cfg-il2pcrc', cmd: 'IL2PCrc', type: 'bool', il2p: true },
    { key: 'il2pkiss', id: 'cfg-il2pkiss', cmd: 'IL2PKiss', type: 'bool', il2p: true },

    { key: 'mode', id: 'cfg-mode', cmd: 'MODE', type: 'select' },
    { key: 'ekiss', id: 'cfg-ekiss', cmd: 'EKiss', type: 'select' },
    { key: 'damask', id: 'cfg-damask', cmd: 'DAMASk', type: 'select' },
    { key: 'echocall', id: 'cfg-echocall', cmd: 'ECHOcall', type: 'callsign' },
    { key: 'txlatency', id: 'cfg-txlatency', cmd: 'TXLatency', type: 'int', min: 0, max: 1000 },
    { key: 'outpost', id: 'cfg-outpost', cmd: 'OUTPOST', type: 'int', min: 0, max: 10000 },
    { key: 'syncs', id: 'cfg-syncs', cmd: 'SYNCs', type: 'int', min: 1, max: 60 },
    { key: 'conmode', id: 'cfg-conmode', cmd: 'CONMode', type: 'select' },
    { key: 'cpactime', id: 'cfg-cpactime', cmd: 'CPactime', type: 'bool' },
    { key: 'fastpoll', id: 'cfg-fastpoll', cmd: 'FASTpoll', type: 'bool' },
    { key: 'bkondel', id: 'cfg-bkondel', cmd: 'BKondel', type: 'bool' },

    { key: 'sendpac', id: 'cfg-sendpac', cmd: 'SEndpac', type: 'char', min: 0, max: 127 },
    { key: 'canline', id: 'cfg-canline', cmd: 'CANline', type: 'char', min: 0, max: 127 },
    { key: 'command', id: 'cfg-command', cmd: 'COMmand', type: 'char', min: 0, max: 127 },
    { key: 'delete', id: 'cfg-delete', cmd: 'DELete', type: 'char', min: 0, max: 127 },
  ];

  const COMPOSITE_IDS = [
    'cfg-txeq-mode',
    'cfg-txeq-freq',
    'cfg-txeq-gain',
    'cfg-compression-mode',
    'cfg-compression-txwin',
    'cfg-compression-rxwin',
    'cfg-bridge-mode',
    'cfg-bridge-call',
    'cfg-bridge-host',
    'cfg-pactime-mode',
    'cfg-pactime-val',
    'cfg-autorun-enabled',
    'cfg-autorun-path',
  ];

  function showCfgAlert(type, message) {
    const el = document.getElementById('opentnc-cfg-alert');
    if (!el) return;
    el.className = `alert-box ${type}`;
    el.textContent = message;
    el.hidden = false;
  }

  function hideCfgAlert() {
    const el = document.getElementById('opentnc-cfg-alert');
    if (el) el.hidden = true;
  }

  function showPresetAlert(type, message) {
    const el = document.getElementById('opentnc-cfg-preset-alert');
    if (!el) return;
    if (!message) {
      el.hidden = true;
      return;
    }
    el.className = `alert-box details-form-row ${type}`;
    el.textContent = message;
    el.hidden = false;
  }

  function setCfgStatusPill(text, state) {
    const pill = document.getElementById('opentnc-cfg-status');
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

  function setCfgStatusBanner(type, message) {
    const banner = document.getElementById('opentnc-cfg-status-banner');
    if (!banner) return;
    if (!message) {
      banner.hidden = true;
      return;
    }
    banner.className = `alert-box details-spaced-top ${type}`;
    banner.textContent = message;
    banner.hidden = false;
  }

  function isValidCallsign(val) {
    if (!val) return false;
    const upper = val.trim().toUpperCase();
    const match = upper.match(/^([A-Z0-9]{1,6})(?:-([0-9]{1,2}))?$/);
    if (!match) return false;
    if (match[2] !== undefined) {
      const ssid = parseInt(match[2], 10);
      if (ssid < 0 || ssid > 15) return false;
    }
    return true;
  }

  function parseCharInput(val) {
    const trimmed = String(val || '').trim();
    if (!trimmed) return NaN;
    if (trimmed.startsWith('$')) {
      return parseInt(trimmed.slice(1), 16);
    }
    return /^0x/i.test(trimmed) ? parseInt(trimmed, 16) : parseInt(trimmed, 10);
  }

  function formatHexByte(num) {
    const n = Number(num);
    if (isNaN(n)) return '';
    return `0x${n.toString(16).toUpperCase().padStart(2, '0')}`;
  }

  function matchSelectOption(selectEl, rawVal) {
    if (!selectEl) return String(rawVal);
    const lower = String(rawVal).trim().toLowerCase();
    for (const opt of selectEl.options) {
      if (opt.value.toLowerCase() === lower) {
        return opt.value;
      }
    }
    return selectEl.options[0]?.value || '';
  }

  function parseDisplayOutput(rawText) {
    const state = {};
    const stats = [];
    const lines = rawText.split(/\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line === 'display' || line.startsWith('cmd:')) continue;

      const isMatch = line.match(/^([A-Za-z0-9!]+)\s+is(?:\s+(.*))?$/i);
      if (isMatch) {
        const cmdLower = isMatch[1].toLowerCase();
        const valStr = (isMatch[2] || '').trim();

        if (cmdLower === 'txeq') {
          const parts = valStr.split(/\s+/);
          const sel = document.getElementById('cfg-txeq-mode');
          state.txeqMode = matchSelectOption(sel, parts[0]);
          state.txeqFreq = parts[1] ? parseInt(parts[1], 10) : 5000;
          state.txeqGain = parts[2] ? parseInt(parts[2], 10) : 0;
          continue;
        }
        if (cmdLower === 'compression') {
          const parts = valStr.split(/\s+/);
          const sel = document.getElementById('cfg-compression-mode');
          state.compressionMode = matchSelectOption(sel, parts[0]);
          state.compressionTxWin = parts[1] ? parseInt(parts[1], 10) : 11;
          state.compressionRxWin = parts[2] ? parseInt(parts[2], 10) : 11;
          continue;
        }
        if (cmdLower === 'bridge') {
          const parts = valStr.split(/\s+/);
          const sel = document.getElementById('cfg-bridge-mode');
          state.bridgeMode = matchSelectOption(sel, parts[0]);
          state.bridgeCall = parts[1] || 'NOCALL';
          state.bridgeHost = parts[2] || 'NOCALL';
          continue;
        }
        if (cmdLower === 'pactime') {
          const parts = valStr.split(/\s+/);
          const sel = document.getElementById('cfg-pactime-mode');
          state.pactimeMode = matchSelectOption(sel, parts[0]);
          state.pactimeVal = parts[1] ? parseInt(parts[1], 10) : 10;
          continue;
        }
        if (cmdLower === 'autorun') {
          const parts = valStr.split(/\s+/).filter(Boolean);
          state.autorunEnabled = (parts[0] || '').toUpperCase() === 'ON';
          state.autorunPath = parts[1] || '';
          continue;
        }

        const field = SIMPLE_FIELDS.find((f) => f.cmd.toLowerCase() === cmdLower);
        if (field) {
          if (field.type === 'bool') {
            state[field.key] = valStr.toLowerCase() === 'on';
          } else if (field.type === 'int') {
            state[field.key] = parseInt(valStr, 10);
          } else if (field.type === 'char') {
            // e.g. "0xD (CTRL-M)" -> "0x0D"
            const hexToken = valStr.split(/\s+/)[0];
            const num = parseCharInput(hexToken);
            state[field.key] = formatHexByte(num);
          } else if (field.type === 'select') {
            const sel = document.getElementById(field.id);
            if (field.key === 'kiss') {
              const lower = valStr.toLowerCase();
              state[field.key] = lower === 'on' || lower === 'auto' ? 'auto' : 'off';
            } else if (field.key === 'carrierdetect' && sel) {
              // V8+ firmware uses "SOftware" instead of "Hdlc"
              if (valStr.toLowerCase() === 'software') {
                const hdlcOpt = Array.from(sel.options).find(
                  (o) => o.value.toLowerCase() === 'hdlc'
                );
                if (hdlcOpt) {
                  hdlcOpt.value = 'SOftware';
                  hdlcOpt.textContent = 'Software (HDLC)';
                }
              }
              state[field.key] = matchSelectOption(sel, valStr);
            } else {
              state[field.key] = matchSelectOption(sel, valStr);
            }
          } else {
            state[field.key] = valStr.toUpperCase();
          }
        }
        continue;
      }

      const statMatch = line.match(/^([^:]+):\s*(\d+)$/);
      if (statMatch) {
        stats.push(`${statMatch[1].trim()}: ${statMatch[2]}`);
      }
    }

    return { state, stats };
  }

  function populateForm(state) {
    for (const field of SIMPLE_FIELDS) {
      const el = document.getElementById(field.id);
      if (!el || state[field.key] === undefined) continue;
      if (field.type === 'bool') {
        el.checked = Boolean(state[field.key]);
      } else {
        el.value = String(state[field.key]);
      }
    }

    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el && val !== undefined) el.value = String(val);
    };
    setVal('cfg-txeq-mode', state.txeqMode);
    setVal('cfg-txeq-freq', state.txeqFreq);
    setVal('cfg-txeq-gain', state.txeqGain);
    setVal('cfg-compression-mode', state.compressionMode);
    setVal('cfg-compression-txwin', state.compressionTxWin);
    setVal('cfg-compression-rxwin', state.compressionRxWin);
    setVal('cfg-bridge-mode', state.bridgeMode);
    setVal('cfg-bridge-call', state.bridgeCall);
    setVal('cfg-bridge-host', state.bridgeHost);
    setVal('cfg-pactime-mode', state.pactimeMode);
    setVal('cfg-pactime-val', state.pactimeVal);
    const autorunEl = document.getElementById('cfg-autorun-enabled');
    if (autorunEl && state.autorunEnabled !== undefined) {
      autorunEl.checked = Boolean(state.autorunEnabled);
    }
    setVal('cfg-autorun-path', state.autorunPath ?? '');

    updateConditionalControls();
    updateSaveButtonLabel();
  }

  function readFormState() {
    const state = {};
    for (const field of SIMPLE_FIELDS) {
      const el = document.getElementById(field.id);
      if (!el) continue;
      if (field.type === 'bool') {
        state[field.key] = el.checked;
      } else if (field.type === 'int') {
        state[field.key] = parseInt(el.value, 10);
      } else if (field.type === 'callsign') {
        state[field.key] = el.value.trim().toUpperCase();
      } else if (field.type === 'char') {
        const num = parseCharInput(el.value);
        state[field.key] = isNaN(num) ? el.value.trim() : formatHexByte(num);
      } else {
        state[field.key] = el.value;
      }
    }

    const getVal = (id) => document.getElementById(id)?.value ?? '';
    state.txeqMode = getVal('cfg-txeq-mode');
    state.txeqFreq = parseInt(getVal('cfg-txeq-freq'), 10);
    state.txeqGain = parseInt(getVal('cfg-txeq-gain'), 10);
    state.compressionMode = getVal('cfg-compression-mode');
    state.compressionTxWin = parseInt(getVal('cfg-compression-txwin'), 10);
    state.compressionRxWin = parseInt(getVal('cfg-compression-rxwin'), 10);
    state.bridgeMode = getVal('cfg-bridge-mode');
    state.bridgeCall = getVal('cfg-bridge-call').trim().toUpperCase();
    state.bridgeHost = getVal('cfg-bridge-host').trim().toUpperCase();
    state.pactimeMode = getVal('cfg-pactime-mode');
    state.pactimeVal = parseInt(getVal('cfg-pactime-val'), 10);
    state.autorunEnabled = Boolean(document.getElementById('cfg-autorun-enabled')?.checked);
    state.autorunPath = getVal('cfg-autorun-path').trim().replace(/\/+$/, '');

    return state;
  }

  function updateConditionalControls() {
    const baudGroup = document.getElementById('cfg-g3ruh-baud-group');
    const pulseGroup = document.getElementById('cfg-g3ruh-pulse-group');
    const txeqModeGroup = document.getElementById('cfg-g3ruh-txeq-mode-group');
    const txeqFreqGroup = document.getElementById('cfg-g3ruh-txeq-freq-group');
    const txeqGainGroup = document.getElementById('cfg-g3ruh-txeq-gain-group');

    if (baudGroup) baudGroup.hidden = !g3ruhSupported;
    if (pulseGroup) pulseGroup.hidden = !g3ruhSupported;
    if (txeqModeGroup) txeqModeGroup.hidden = !g3ruhSupported;

    const txeqMode = document.getElementById('cfg-txeq-mode')?.value || 'Flat';
    const showTxeqParams = g3ruhSupported && txeqMode !== 'Flat';
    if (txeqFreqGroup) txeqFreqGroup.hidden = !showTxeqParams;
    if (txeqGainGroup) txeqGainGroup.hidden = !showTxeqParams;

    const g3ruhPreset = document.getElementById('cfg-preset-g3ruh');
    if (g3ruhPreset) {
      g3ruhPreset.disabled = isBusy || !g3ruhSupported;
    }

    const bridgeMode = document.getElementById('cfg-bridge-mode')?.value || 'Off';
    const bridgeCall = document.getElementById('cfg-bridge-call');
    const bridgeHost = document.getElementById('cfg-bridge-host');
    if (bridgeCall) bridgeCall.disabled = isBusy || bridgeMode === 'Off';
    if (bridgeHost) bridgeHost.disabled = isBusy || bridgeMode === 'Off';

    const il2pRow = document.getElementById('cfg-il2p-row');
    if (il2pRow) il2pRow.hidden = !il2pSupported;

    const xidGroup = document.getElementById('cfg-xid-group');
    if (xidGroup) xidGroup.hidden = !xidSupported;

    const autorunRow = document.getElementById('cfg-autorun-row');
    if (autorunRow) autorunRow.hidden = !autorunSupported;
  }

  function updateSaveButtonLabel() {
    const saveBtn = document.getElementById('btn-cfg-save');
    const saveStayBtn = document.getElementById('btn-cfg-save-stay');
    const kissVal = document.getElementById('cfg-kiss')?.value;
    const isAuto = kissVal === 'auto';
    if (saveBtn) {
      saveBtn.textContent = isAuto
        ? 'Save to Flash & Enter KISS Mode'
        : 'Save Permanently to Flash';
    }
    if (saveStayBtn) {
      saveStayBtn.hidden = !isAuto;
    }
  }

  function getChangedKeys(current, baseline) {
    if (!baseline) return [];
    const changed = [];
    for (const key of Object.keys(baseline)) {
      if (current[key] !== baseline[key]) {
        changed.push(key);
      }
    }
    return changed;
  }

  function refreshDirtyBanner() {
    sectionTracker?.refresh();
    if (!client.isConnected || !loadedState) {
      setCfgStatusBanner(null, '');
      stickySaveBar?.setState({ type: null, message: '', disabled: true });
      return;
    }
    const current = readFormState();
    const changed = getChangedKeys(current, loadedState);
    if (changed.length > 0) {
      setCfgStatusBanner(
        'warning',
        `You have ${changed.length} unsaved change${changed.length === 1 ? '' : 's'}. Click "${document.getElementById('btn-cfg-save')?.textContent || 'Save'}" to write to flash.`
      );
      stickySaveBar?.setState({
        type: 'warning',
        message: `${changed.length} unsaved change${changed.length === 1 ? '' : 's'} — save to flash before disconnecting.`,
        disabled: isBusy,
      });
    } else if (ramOnlyApplied) {
      setCfgStatusBanner(
        'info',
        'Changes are active in RAM only and will be lost on reboot until you save to flash.'
      );
      stickySaveBar?.setState({
        type: 'info',
        message: 'Temporary settings active (resets on reboot).',
        disabled: isBusy,
      });
    } else if (!current.mycall || current.mycall === 'NOCALL') {
      setCfgStatusBanner(
        'warning',
        'MYCALL is currently NOCALL. Enter your amateur radio callsign before transmitting.'
      );
      stickySaveBar?.setState({ type: null, message: '', disabled: true });
    } else {
      setCfgStatusBanner('success', 'All settings match the connected OpenTNC.');
      stickySaveBar?.setState({ type: null, message: '', disabled: true });
    }
  }

  function setUiEnabled(connected) {
    const busy = isBusy;
    const connectBtn = document.getElementById('btn-cfg-connect');
    const disconnectGroup = document.getElementById('cfg-disconnect-group');
    const connectHint = document.getElementById('opentnc-cfg-connect-hint');
    const lockedHint = document.getElementById('opentnc-cfg-locked-hint');
    if (connectBtn) connectBtn.disabled = busy || connected || !('serial' in navigator);
    if (disconnectGroup) disconnectGroup.hidden = !connected;
    if (connectHint) connectHint.hidden = connected;
    if (lockedHint) lockedHint.hidden = connected;

    for (const field of SIMPLE_FIELDS) {
      const el = document.getElementById(field.id);
      if (el) el.disabled = busy;
    }
    for (const id of COMPOSITE_IDS) {
      const el = document.getElementById(id);
      if (el) el.disabled = busy;
    }

    document.querySelectorAll('#opentnc-config-panel .btn-preset').forEach((btn) => {
      btn.disabled = busy;
    });

    const shareBtn = document.getElementById('btn-cfg-share-link');
    if (shareBtn) shareBtn.disabled = busy;

    const deviceOnlyIds = [
      'btn-cfg-reload',
      'btn-cfg-apply-ram',
      'btn-cfg-save',
      'btn-cfg-save-stay',
      'btn-cfg-reset',
    ];
    for (const id of deviceOnlyIds) {
      const el = document.getElementById(id);
      if (el) el.disabled = busy || !connected;
    }

    updateConditionalControls();
  }

  function renderStats(stats) {
    const box = document.getElementById('cfg-stats-box');
    if (!box) return;
    if (!client.isConnected) {
      box.textContent = 'Connect to an OpenTNC to view packet and FX.25 statistics.';
      return;
    }
    box.textContent =
      stats.length > 0 ? stats.join('\n') : 'No non-zero packet statistics reported yet.';
  }

  function renderDeviceIdentity(state) {
    const infoBox = document.getElementById('opentnc-cfg-device-info');
    if (!infoBox) return;
    if (!client.isConnected || !state) {
      infoBox.hidden = true;
      infoBox.textContent = '';
      return;
    }
    const callsign = state.mycall || '(unset)';
    const kissLabel = state.kiss === 'auto' ? 'Auto (KISS on boot)' : 'Off (Command prompt)';
    const firmwareLabel = OpenTncSerialClient.formatVersion(client.deviceVersionInfo);
    const features = [
      'AX.25 / FX.25',
      g3ruhSupported ? 'G3RUH 9600' : '1200 AFSK',
      il2pSupported ? 'IL2P' : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const parts = [
      firmwareLabel ? `Firmware: ${firmwareLabel}` : null,
      `Callsign: ${callsign}`,
      `Startup KISS: ${kissLabel}`,
      `Features: ${features}`,
    ].filter(Boolean);
    infoBox.textContent = `Connected OpenTNC — ${parts.join(' | ')}`;
    infoBox.hidden = false;
  }

  async function loadConfigFromDevice() {
    setActivePresetButton(null);
    setCfgStatusPill('Reading...', 'ready');
    // Query current mode, switch to expert so DISPLAY includes all parameters, then read DISPLAY
    const modeResp = await client.sendCommand('mode expert');
    const priorModeMatch = modeResp.match(/was\s+(Normal|Expert)/i);
    const priorMode = priorModeMatch ? priorModeMatch[1] : null;

    const kissHelpOut = await client.sendCommand('help kiss');
    kissUsesNowSyntax = /\bnow\b/i.test(kissHelpOut);

    if (!client.versionChecked) {
      await client.detectVersion();
    }

    const displayOut = await client.sendCommand('display', { timeoutMs: 4000 });
    lastDisplayOutput = displayOut || '';
    const parsed = parseDisplayOutput(displayOut);

    if (priorMode && priorMode.toLowerCase() !== 'expert') {
      await client.sendCommand(`mode ${priorMode.toLowerCase()}`);
      parsed.state.mode = priorMode;
    }

    g3ruhSupported = parsed.state.baud !== undefined;
    il2pSupported = parsed.state.il2p !== undefined;
    autorunSupported = parsed.state.autorunEnabled !== undefined;
    xidSupported = parsed.state.xid !== undefined;
    loadedState = parsed.state;
    loadedStats = parsed.stats;
    ramOnlyApplied = false;

    populateForm(loadedState);
    sectionTracker?.snapshot();
    renderStats(loadedStats);
    renderDeviceIdentity(loadedState);
    const idSuffix = loadedState.mycall ? ` (${loadedState.mycall})` : '';
    setCfgStatusPill(`Connected${idSuffix}`, 'connected');
    refreshDirtyBanner();

    if (autorunSupported) {
      window.syncOpenTncFilesAutorunUi?.({
        enabled: loadedState.autorunEnabled,
        path: loadedState.autorunPath,
      });
      if (typeof window.refreshOpenTncFilesView === 'function') {
        await window.refreshOpenTncFilesView();
      }
    } else if (typeof window.resetOpenTncFilesView === 'function') {
      window.resetOpenTncFilesView();
    }
  }

  async function connectOpenTncConfig() {
    if (isBusy) return;
    hideCfgAlert();
    if (!('serial' in navigator)) {
      showCfgAlert('error', 'Web Serial is not supported in this browser.');
      return;
    }

    try {
      const offlineState = readFormState();
      const shouldPromptOffline = hasOfflineEdits;

      isBusy = true;
      factoryDefaultsState = readFormState();
      sectionTracker =
        typeof createSectionDirtyTracker === 'function'
          ? createSectionDirtyTracker('#opentnc-config-panel')
          : null;
      sectionTracker?.snapshot();
      setUiEnabled(false);
      updateSaveButtonLabel();
      setCfgStatusPill('Connecting...', 'ready');

      await client.connect();
      await client.enterCommandMode(() => {
        setCfgStatusPill('Escaping mode...', 'ready');
      });

      await loadConfigFromDevice();
      setUiEnabled(true);
      if (shouldPromptOffline) {
        const mergedState = { ...loadedState };
        for (const key of Object.keys(loadedState)) {
          if (key in offlineState && offlineState[key] !== undefined) {
            if (key === 'mycall' && offlineState.mycall === 'NOCALL' && loadedState.mycall) {
              continue;
            }
            mergedState[key] = offlineState[key];
          }
        }
        if (getChangedKeys(mergedState, loadedState).length > 0) {
          const keepOffline = confirm(
            'The settings currently in the form differ from your connected OpenTNC.\n\n' +
              "Click OK to keep the form's settings (so you can review and save them to the OpenTNC).\n" +
              "Click Cancel to load the OpenTNC's current settings instead."
          );
          if (keepOffline) {
            populateForm(mergedState);
            refreshDirtyBanner();
            showCfgAlert(
              'info',
              'Kept form settings on top of the connected OpenTNC. Review and save when ready.'
            );
          } else {
            showCfgAlert('info', 'Loaded current settings from connected OpenTNC.');
          }
        }
      }
      hasOfflineEdits = false;
      trackPostHog('opentnc_config_connect_success', {
        firmware_version: client.deviceVersionInfo?.version || 'unknown',
      });
    } catch (err) {
      await client.disconnect();
      loadedState = null;
      setCfgStatusPill('Disconnected', 'disconnected');
      factoryDefaultsState = readFormState();
      sectionTracker =
        typeof createSectionDirtyTracker === 'function'
          ? createSectionDirtyTracker('#opentnc-config-panel')
          : null;
      sectionTracker?.snapshot();
      setUiEnabled(false);
      updateSaveButtonLabel();
      if (err?.name === 'NotFoundError') {
        showCfgAlert('warning', `No serial port selected. ${getOsConnectionHint('serial')}`);
      } else if (err?.name === 'SecurityError' || err?.name === 'NetworkError') {
        trackException(err, { module: 'opentnc_config', action: 'connect' });
        showCfgAlert('error', `${err.message || String(err)} ${getOsConnectionHint('serial')}`);
      } else {
        trackException(err, { module: 'opentnc_config', action: 'connect' });
        showCfgAlert('error', err.message || String(err));
      }
    } finally {
      isBusy = false;
      setUiEnabled(client.isConnected);
    }
  }

  function resetDisconnectedState() {
    loadedState = null;
    loadedStats = [];
    ramOnlyApplied = false;
    setActivePresetButton(null);
    setCfgStatusPill('Disconnected', 'disconnected');
    setCfgStatusBanner(null, '');
    showPresetAlert(null, '');
    renderDeviceIdentity(null);
    renderStats([]);
    refreshDirtyBanner();
    factoryDefaultsState = readFormState();
    sectionTracker =
      typeof createSectionDirtyTracker === 'function'
        ? createSectionDirtyTracker('#opentnc-config-panel')
        : null;
    sectionTracker?.snapshot();
    stickySaveBar =
      typeof createStickySaveBar === 'function'
        ? createStickySaveBar({
            barId: 'opentnc-sticky-save-bar',
            targetPanelSelector: '#opentnc-actions-panel',
            saveButtonId: 'btn-cfg-save',
          })
        : null;
    setUiEnabled(false);
    updateSaveButtonLabel();
    window.resetOpenTncFilesView?.();
  }

  async function disconnectOpenTncConfig() {
    await client.disconnect();
    hasOfflineEdits = true;
    g3ruhSupported = true;
    il2pSupported = true;
    autorunSupported = true;
    xidSupported = true;
    resetDisconnectedState();
  }

  function validateForm(state) {
    if (!isValidCallsign(state.mycall)) {
      return 'MYCALL must be a valid amateur radio callsign (e.g. NA6D or NA6D-1, up to 6 chars + optional -0 to -15).';
    }
    if (state.unproto && !isValidCallsign(state.unproto)) {
      return 'UNPROTO must be a valid callsign/destination (e.g. CQ or APRS).';
    }
    if (state.echocall && !isValidCallsign(state.echocall)) {
      return 'ECHOCALL must be a valid callsign (e.g. NOCALL or NA6D-7).';
    }
    if (state.bridgeCall && !isValidCallsign(state.bridgeCall)) {
      return 'Bridge Callsign must be a valid callsign (e.g. NA6D-1).';
    }
    if (state.bridgeHost && !isValidCallsign(state.bridgeHost)) {
      return 'Host Callsign must be a valid callsign (e.g. NA6D-2).';
    }

    for (const field of SIMPLE_FIELDS) {
      if (field.g3ruh && !g3ruhSupported) continue;
      const val = state[field.key];
      if (field.type === 'int') {
        if (isNaN(val) || val < field.min || val > field.max) {
          return `${field.cmd} must be between ${field.min} and ${field.max}.`;
        }
      } else if (field.type === 'char') {
        const num = parseCharInput(val);
        if (isNaN(num) || num < field.min || num > field.max) {
          return `${field.cmd} must be a valid character code (${field.min}–${field.max} or 0x00–0x7F).`;
        }
      }
    }

    if (g3ruhSupported) {
      if (isNaN(state.txeqFreq) || state.txeqFreq < 2400 || state.txeqFreq > 10000) {
        return 'TXEQ Frequency must be between 2400 and 10000 Hz.';
      }
      if (isNaN(state.txeqGain) || state.txeqGain < -100 || state.txeqGain > 100) {
        return 'TXEQ Gain must be between -100 and +100 cB.';
      }
    }

    if (
      isNaN(state.compressionTxWin) ||
      state.compressionTxWin < 9 ||
      state.compressionTxWin > 15
    ) {
      return 'Compression TX Window Bits must be between 9 and 15.';
    }
    if (
      isNaN(state.compressionRxWin) ||
      state.compressionRxWin < 9 ||
      state.compressionRxWin > 15
    ) {
      return 'Compression RX Window Bits must be between 9 and 15.';
    }
    if (isNaN(state.pactimeVal) || state.pactimeVal < 0 || state.pactimeVal > 255) {
      return 'PACTIME Value must be between 0 and 255.';
    }
    if (autorunSupported) {
      if (state.autorunPath) {
        const mounts =
          typeof window.getOpenTncMounts === 'function' ? window.getOpenTncMounts() : ['/flash'];
        const pathErr = validateOpenTncStoragePath(state.autorunPath, {
          mounts,
          maxLength: 31,
          label: 'AUTORun path',
          allowDirectory: true,
        });
        if (pathErr) {
          return pathErr;
        }
      }
      if (state.autorunEnabled && !state.autorunPath) {
        return 'AUTORun cannot be enabled without a script or directory path (e.g. /flash/startup.cfg or /flash/startup).';
      }
    }
    return null;
  }

  function buildCommandsToApply(current, baseline) {
    const commands = [];
    const changed = new Set(getChangedKeys(current, baseline));

    // Order matters: BAUD resets modulator/demodulator in firmware, so send BAUD first.
    const orderedSimple = [
      ...SIMPLE_FIELDS.filter((f) => f.key === 'baud'),
      ...SIMPLE_FIELDS.filter((f) => f.key !== 'baud' && f.key !== 'kiss' && f.key !== 'mode'),
    ];

    for (const field of orderedSimple) {
      if (field.g3ruh && !g3ruhSupported) continue;
      if (field.il2p && !il2pSupported) continue;
      if (field.xid && !xidSupported) continue;
      if (!changed.has(field.key)) continue;
      const val = current[field.key];
      const arg = field.type === 'bool' ? (val ? 'on' : 'off') : String(val);
      commands.push(`${field.cmd} ${arg}`);
    }

    if (
      g3ruhSupported &&
      (changed.has('txeqMode') || changed.has('txeqFreq') || changed.has('txeqGain'))
    ) {
      if (current.txeqMode === 'Flat') {
        commands.push('TXEQ Flat');
      } else {
        commands.push(`TXEQ ${current.txeqMode} ${current.txeqFreq} ${current.txeqGain}`);
      }
    }

    if (
      changed.has('compressionMode') ||
      changed.has('compressionTxWin') ||
      changed.has('compressionRxWin')
    ) {
      commands.push(
        `COMPression ${current.compressionMode} ${current.compressionTxWin} ${current.compressionRxWin}`
      );
    }

    if (changed.has('bridgeMode') || changed.has('bridgeCall') || changed.has('bridgeHost')) {
      commands.push(`BRIDGE ${current.bridgeMode} ${current.bridgeCall} ${current.bridgeHost}`);
    }

    if (changed.has('pactimeMode') || changed.has('pactimeVal')) {
      commands.push(`PACTime ${current.pactimeMode} ${current.pactimeVal}`);
    }

    if (autorunSupported && (changed.has('autorunEnabled') || changed.has('autorunPath'))) {
      if (changed.has('autorunPath')) {
        if (current.autorunPath === '') {
          commands.push('AUTORun ""');
        } else {
          commands.push(`AUTORun ${current.autorunPath}`);
          if (!current.autorunEnabled) {
            commands.push('AUTORun OFF');
          }
        }
      } else {
        commands.push(`AUTORun ${current.autorunEnabled ? 'ON' : 'OFF'}`);
      }
    }

    if (changed.has('mode')) {
      commands.push(`MODE ${current.mode}`);
    }

    return commands;
  }

  async function applySettings(saveToFlash, { stayInCmd = false } = {}) {
    if (isBusy || !client.isConnected) return;
    hideCfgAlert();
    showPresetAlert(null, '');

    const current = readFormState();
    const validationErr = validateForm(current);
    if (validationErr) {
      setCfgStatusBanner('error', validationErr);
      return;
    }

    if (current.mycall === 'NOCALL') {
      const proceed = window.confirm(
        'MYCALL is currently set to NOCALL. OpenTNC will refuse to transmit or connect until a valid callsign is set.\n\nContinue anyway?'
      );
      if (!proceed) return;
    }

    try {
      isBusy = true;
      factoryDefaultsState = readFormState();
      sectionTracker =
        typeof createSectionDirtyTracker === 'function'
          ? createSectionDirtyTracker('#opentnc-config-panel')
          : null;
      sectionTracker?.snapshot();
      setUiEnabled(false);
      updateSaveButtonLabel();
      setCfgStatusPill(saveToFlash ? 'Saving...' : 'Applying...', 'ready');

      const cmds = buildCommandsToApply(current, loadedState);
      const kissChanged = current.kiss !== loadedState.kiss;

      // Ensure expert mode is active while writing so *expert parameters succeed
      if (cmds.length > 0) {
        await client.sendCommand('mode expert');
        for (const cmd of cmds) {
          const resp = await client.sendCommand(cmd);
          if (/Syntax:|Incorrect|Unknown command/i.test(resp)) {
            throw new Error(`OpenTNC rejected "${cmd}": ${resp.trim()}`);
          }
        }
        // Restore user's chosen console mode
        await client.sendCommand(`mode ${current.mode}`);
      }

      const kissArg = current.kiss === 'auto' ? (kissUsesNowSyntax ? 'on' : 'auto') : 'off';

      if (saveToFlash) {
        if (kissChanged || current.kiss === 'auto') {
          await client.sendCommand(`KISS ${kissArg}`);
        }
        await client.sendCommand('SAVE!', { timeoutMs: 4000 });

        if (current.kiss === 'auto' && !stayInCmd) {
          const enterKissCmd = kissUsesNowSyntax ? 'KISS now\r' : 'KISS on\r';
          await client.writeText(enterKissCmd);
          await new Promise((resolve) => setTimeout(resolve, 1200));
          await disconnectOpenTncConfig();
          setCfgStatusBanner(
            'success',
            'Configuration saved to flash and OpenTNC entered KISS mode. You can now use your APRS / packet software.'
          );
          trackPostHog('opentnc_config_save_kiss');
          return;
        }

        await loadConfigFromDevice();
        if (current.kiss === 'auto' && stayInCmd) {
          setCfgStatusBanner(
            'success',
            'Configuration saved permanently to OpenTNC flash (stayed in cmd: mode; KISS will start on next boot).'
          );
          trackPostHog('opentnc_config_save_stay_cmd');
        } else {
          setCfgStatusBanner('success', 'Configuration saved permanently to OpenTNC flash.');
          trackPostHog('opentnc_config_save');
        }
      } else {
        // Do NOT send KISS off/auto/on during RAM-only apply: in OpenTNC firmware,
        // changing KISS startup mode immediately writes to flash (board_save_parameters).
        const pendingKiss = current.kiss;
        await loadConfigFromDevice();
        if (kissChanged) {
          const kissEl = document.getElementById('cfg-kiss');
          if (kissEl) kissEl.value = pendingKiss;
          updateSaveButtonLabel();
        }
        ramOnlyApplied = true;
        refreshDirtyBanner();
        setCfgStatusBanner(
          'info',
          kissChanged
            ? 'Settings applied to RAM only. KISS startup mode was not written to flash and KISS mode was not entered — click "Save to Flash & Enter KISS Mode" when ready.'
            : 'Settings applied to RAM only (reverts on reboot; stays in command mode).'
        );
      }
    } catch (err) {
      trackException(err, { module: 'opentnc_config', action: saveToFlash ? 'save' : 'apply' });
      setCfgStatusBanner('error', err.message || String(err));
      setCfgStatusPill(client.isConnected ? 'Connected' : 'Disconnected', 'connected');
    } finally {
      isBusy = false;
      setUiEnabled(client.isConnected);
    }
  }

  async function resetToDefaults() {
    if (isBusy || !client.isConnected) return;
    hideCfgAlert();
    showPresetAlert(null, '');
    const promptMsg = hasUnsavedChanges()
      ? 'You have unsaved changes. Reset all OpenTNC parameters to factory defaults and discard your changes? (This will also reset MYCALL to NOCALL.)'
      : 'Reset all OpenTNC parameters to factory defaults? (This will also reset MYCALL to NOCALL.)';
    const confirmed = window.confirm(promptMsg);
    if (!confirmed) return;

    try {
      isBusy = true;
      factoryDefaultsState = readFormState();
      sectionTracker =
        typeof createSectionDirtyTracker === 'function'
          ? createSectionDirtyTracker('#opentnc-config-panel')
          : null;
      sectionTracker?.snapshot();
      setUiEnabled(false);
      updateSaveButtonLabel();
      setCfgStatusPill('Resetting...', 'ready');

      await client.sendCommand('RESET');
      await loadConfigFromDevice();
      ramOnlyApplied = true;
      refreshDirtyBanner();
      setCfgStatusBanner(
        'info',
        'Working parameters reset to factory defaults in RAM. Set your MYCALL and click Save to persist.'
      );
      trackPostHog('opentnc_config_reset');
    } catch (err) {
      trackException(err, { module: 'opentnc_config', action: 'reset' });
      setCfgStatusBanner('error', err.message || String(err));
    } finally {
      isBusy = false;
      setUiEnabled(client.isConnected);
    }
  }

  function setActivePresetButton(presetKey) {
    activePresetKey = presetKey || null;
    document.querySelectorAll('#opentnc-config-panel .btn-preset').forEach((btn) => {
      const isMatch = Boolean(presetKey) && btn.id === `cfg-preset-${presetKey}`;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
    });
  }

  function applyPreset(presetKey, { silent = false } = {}) {
    const preset = PRESETS[presetKey];
    if (!preset) return;
    hideCfgAlert();
    if (!client.isConnected) hasOfflineEdits = true;
    const current = readFormState();
    const base = factoryDefaultsState
      ? { ...factoryDefaultsState, mycall: current.mycall }
      : current;
    const merged = { ...base, ...preset.values };
    populateForm(merged);
    setActivePresetButton(presetKey);
    refreshDirtyBanner();
    if (!silent) {
      const msg = client.isConnected
        ? `Applied "${preset.label}" preset to fields. Review and click Save.`
        : `Applied "${preset.label}" preset. Connect your OpenTNC to apply or save, or copy a shareable link.`;
      showPresetAlert('info', msg);
      trackPostHog('opentnc_config_preset', { preset: presetKey });
    }
  }

  const COMPOSITE_URL_KEYS = [
    'txeqMode',
    'txeqFreq',
    'txeqGain',
    'compressionMode',
    'compressionTxWin',
    'compressionRxWin',
    'bridgeMode',
    'bridgeCall',
    'bridgeHost',
    'pactimeMode',
    'pactimeVal',
  ];

  function hasConfigUrlParameters() {
    if (!window.location.search) return false;
    const params = new URLSearchParams(window.location.search);
    if (params.has('preset') && PRESETS[params.get('preset')]) return true;
    for (const field of SIMPLE_FIELDS) {
      if (field.key !== 'mycall' && params.has(field.key)) return true;
    }
    return COMPOSITE_URL_KEYS.some((key) => params.has(key));
  }

  function applyUrlParameters() {
    if (!window.location.search) return;
    const params = new URLSearchParams(window.location.search);

    const presetParam = params.get('preset');
    if (presetParam && PRESETS[presetParam]) {
      applyPreset(presetParam, { silent: true });
    }

    let hasIndividualOverride = false;
    for (const field of SIMPLE_FIELDS) {
      if (field.key === 'mycall') continue;
      if (field.g3ruh && !g3ruhSupported) continue;
      if (field.il2p && !il2pSupported) continue;
      if (field.xid && !xidSupported) continue;
      const raw = params.get(field.key);
      if (raw === null) continue;
      const el = document.getElementById(field.id);
      if (!el) continue;
      if (field.type === 'bool') {
        el.checked = raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'on';
      } else {
        el.value = raw;
      }
      hasIndividualOverride = true;
    }

    const compositeMap = [
      ['txeqMode', 'cfg-txeq-mode', true],
      ['txeqFreq', 'cfg-txeq-freq', true],
      ['txeqGain', 'cfg-txeq-gain', true],
      ['compressionMode', 'cfg-compression-mode', false],
      ['compressionTxWin', 'cfg-compression-txwin', false],
      ['compressionRxWin', 'cfg-compression-rxwin', false],
      ['bridgeMode', 'cfg-bridge-mode', false],
      ['bridgeCall', 'cfg-bridge-call', false],
      ['bridgeHost', 'cfg-bridge-host', false],
      ['pactimeMode', 'cfg-pactime-mode', false],
      ['pactimeVal', 'cfg-pactime-val', false],
      ['autorunPath', 'cfg-autorun-path', false],
    ];
    for (const [paramKey, id, requiresG3ruh] of compositeMap) {
      if (requiresG3ruh && !g3ruhSupported) continue;
      const raw = params.get(paramKey);
      if (raw === null) continue;
      const el = document.getElementById(id);
      if (el) {
        el.value = raw;
        hasIndividualOverride = true;
      }
    }

    const rawAutorunEnabled = params.get('autorunEnabled');
    if (rawAutorunEnabled !== null) {
      const autorunEl = document.getElementById('cfg-autorun-enabled');
      if (autorunEl) {
        autorunEl.checked =
          rawAutorunEnabled === '1' ||
          rawAutorunEnabled.toLowerCase() === 'true' ||
          rawAutorunEnabled.toLowerCase() === 'on';
        hasIndividualOverride = true;
      }
    }

    if (hasIndividualOverride) {
      setActivePresetButton(null);
    }

    updateConditionalControls();
    updateSaveButtonLabel();
    refreshDirtyBanner();
  }

  function generateShareableLink() {
    const url = new URL(window.location.origin + window.location.pathname);
    url.hash = 'config';

    const activeBoard = document.querySelector('.board-card.active')?.dataset.board;
    if (activeBoard && activeBoard !== 'na6d') {
      url.searchParams.set('board', activeBoard);
    }

    const fwSelect = document.getElementById('opentnc-firmware-select');
    if (
      fwSelect &&
      fwSelect.value &&
      fwSelect.value !== 'custom' &&
      fwSelect.value !== fwSelect.dataset.defaultVersion
    ) {
      url.searchParams.set('fw', fwSelect.value);
    }

    if (activePresetKey && PRESETS[activePresetKey]) {
      url.searchParams.set('preset', activePresetKey);
      return url.toString();
    }

    const state = readFormState();
    for (const field of SIMPLE_FIELDS) {
      if (field.key === 'mycall') continue;
      if (field.g3ruh && !g3ruhSupported) continue;
      if (field.il2p && !il2pSupported) continue;
      if (field.xid && !xidSupported) continue;
      const val = state[field.key];
      if (val === undefined || val === null) continue;
      if (field.type === 'bool') {
        url.searchParams.set(field.key, val ? '1' : '0');
      } else if (field.type === 'int') {
        if (!isNaN(val)) url.searchParams.set(field.key, String(val));
      } else if (String(val) !== '') {
        url.searchParams.set(field.key, String(val));
      }
    }

    if (g3ruhSupported && state.txeqMode) {
      url.searchParams.set('txeqMode', state.txeqMode);
      if (state.txeqMode !== 'Flat') {
        if (!isNaN(state.txeqFreq)) url.searchParams.set('txeqFreq', String(state.txeqFreq));
        if (!isNaN(state.txeqGain)) url.searchParams.set('txeqGain', String(state.txeqGain));
      }
    }
    if (state.compressionMode) {
      url.searchParams.set('compressionMode', state.compressionMode);
      if (!isNaN(state.compressionTxWin)) {
        url.searchParams.set('compressionTxWin', String(state.compressionTxWin));
      }
      if (!isNaN(state.compressionRxWin)) {
        url.searchParams.set('compressionRxWin', String(state.compressionRxWin));
      }
    }
    if (state.bridgeMode) {
      url.searchParams.set('bridgeMode', state.bridgeMode);
      if (state.bridgeMode !== 'Off') {
        if (state.bridgeCall) url.searchParams.set('bridgeCall', state.bridgeCall);
        if (state.bridgeHost) url.searchParams.set('bridgeHost', state.bridgeHost);
      }
    }
    if (state.pactimeMode) {
      url.searchParams.set('pactimeMode', state.pactimeMode);
      if (!isNaN(state.pactimeVal)) url.searchParams.set('pactimeVal', String(state.pactimeVal));
    }
    if (autorunSupported) {
      url.searchParams.set('autorunEnabled', state.autorunEnabled ? '1' : '0');
      if (state.autorunPath) url.searchParams.set('autorunPath', state.autorunPath);
    }

    return url.toString();
  }

  client.onDisconnectCallback = () => {
    resetDisconnectedState();
    showCfgAlert('info', 'OpenTNC disconnected.');
  };

  function hasUnsavedChanges() {
    return Boolean(
      client.isConnected && loadedState && getChangedKeys(readFormState(), loadedState).length > 0
    );
  }

  async function refreshConfigFromDevice() {
    if (!client.isConnected || isBusy) return false;
    isBusy = true;
    setUiEnabled(false);
    try {
      await loadConfigFromDevice();
      return true;
    } finally {
      isBusy = false;
      setUiEnabled(client.isConnected);
    }
  }

  window.disconnectOpenTncConfig = disconnectOpenTncConfig;
  window.hasOpenTncUnsavedChanges = hasUnsavedChanges;
  window.refreshOpenTncConfig = refreshConfigFromDevice;
  window.syncOpenTncAutorunUi = ({ enabled, path }) => {
    if (!loadedState) return;
    loadedState.autorunEnabled = Boolean(enabled);
    loadedState.autorunPath = path || '';
    const autorunEl = document.getElementById('cfg-autorun-enabled');
    const pathEl = document.getElementById('cfg-autorun-path');
    if (autorunEl) autorunEl.checked = loadedState.autorunEnabled;
    if (pathEl) pathEl.value = loadedState.autorunPath;
    refreshDirtyBanner();
  };

  document.addEventListener('DOMContentLoaded', () => {
    const isFirefox = /Firefox\//i.test(navigator.userAgent);
    const hasNativeSerial = 'serial' in navigator && !isFirefox;
    const serialWarn = document.getElementById('opentnc-serial-warning');
    if (serialWarn) serialWarn.hidden = hasNativeSerial;
    const connectBtn = document.getElementById('btn-cfg-connect');
    if (connectBtn && !hasNativeSerial) connectBtn.disabled = true;

    document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetTab = document.getElementById(btn.dataset.jumpTab);
        if (targetTab) {
          targetTab.click();
          targetTab.focus();
        }
      });
    });

    document.getElementById('btn-cfg-connect')?.addEventListener('click', connectOpenTncConfig);
    document.getElementById('btn-cfg-disconnect')?.addEventListener('click', () => {
      if (hasUnsavedChanges()) {
        const confirmed = confirm(
          'You have unsaved changes that have not been written to the OpenTNC. Disconnect anyway?'
        );
        if (!confirmed) return;
      }
      disconnectOpenTncConfig();
    });
    window.addEventListener('beforeunload', (e) => {
      if (hasUnsavedChanges()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    document.getElementById('btn-cfg-reload')?.addEventListener('click', async () => {
      if (isBusy || !client.isConnected) return;
      if (
        hasUnsavedChanges() &&
        !confirm(
          'You have unsaved changes that have not been written to the OpenTNC. Reload from the OpenTNC and discard your changes?'
        )
      ) {
        return;
      }
      hideCfgAlert();
      showPresetAlert(null, '');
      try {
        isBusy = true;
        factoryDefaultsState = readFormState();
        sectionTracker =
          typeof createSectionDirtyTracker === 'function'
            ? createSectionDirtyTracker('#opentnc-config-panel')
            : null;
        sectionTracker?.snapshot();
        setUiEnabled(false);
        updateSaveButtonLabel();
        await loadConfigFromDevice();
        setCfgStatusBanner('info', 'Reloaded current settings from OpenTNC.');
      } catch (err) {
        setCfgStatusBanner('error', err.message || String(err));
      } finally {
        isBusy = false;
        setUiEnabled(client.isConnected);
      }
    });
    document
      .getElementById('btn-cfg-apply-ram')
      ?.addEventListener('click', () => applySettings(false));
    document.getElementById('btn-cfg-save')?.addEventListener('click', () => applySettings(true));
    document
      .getElementById('btn-cfg-save-stay')
      ?.addEventListener('click', () => applySettings(true, { stayInCmd: true }));
    document.getElementById('btn-cfg-share-link')?.addEventListener('click', () => {
      const btn = document.getElementById('btn-cfg-share-link');
      const url = generateShareableLink();
      copyToClipboard(url)
        .then(() => {
          if (btn) {
            const originalText = btn.textContent;
            btn.textContent = 'Copied to Clipboard! ✓';
            btn.classList.add('btn-accent');
            btn.classList.remove('btn-primary');
            setTimeout(() => {
              btn.textContent = originalText;
              btn.classList.remove('btn-accent');
              btn.classList.add('btn-primary');
            }, 2000);
          }
          setCfgStatusBanner(
            'success',
            'Shareable configuration link copied to clipboard (MYCALL excluded).'
          );
          trackPostHog('opentnc_copy_shareable_link');
        })
        .catch((err) => {
          setCfgStatusBanner('error', `Failed to copy link: ${err.message}`);
          trackException(err, { module: 'opentnc_config', action: 'copy_shareable_link' });
        });
    });
    document.getElementById('btn-cfg-reset')?.addEventListener('click', resetToDefaults);

    window.getOpenTncConfigDiagnostics = () => ({
      connected: client?.isConnected() || false,
      firmwareVersion: client?.firmwareVersion || null,
      lastDisplayOutput: typeof lastDisplayOutput === 'string' ? lastDisplayOutput : '',
      loadedStats: loadedStats || null,
    });

    document
      .getElementById('cfg-preset-kiss')
      ?.addEventListener('click', () => applyPreset('kiss'));
    document
      .getElementById('cfg-preset-packet')
      ?.addEventListener('click', () => applyPreset('packet'));
    document
      .getElementById('cfg-preset-aprs-digi')
      ?.addEventListener('click', () => applyPreset('aprs-digi'));
    document
      .getElementById('cfg-preset-g3ruh')
      ?.addEventListener('click', () => applyPreset('g3ruh'));

    // Auto-update modulator/demodulator when BAUD changes (matching firmware baud_handler)
    document.getElementById('cfg-baud')?.addEventListener('change', (e) => {
      const mod = document.getElementById('cfg-modulator');
      const demod = document.getElementById('cfg-demodulator');
      if (e.target.value === '9600') {
        if (mod) mod.value = '2';
        if (demod) demod.value = '5';
      } else {
        if (mod) mod.value = '1';
        if (demod) demod.value = '4';
      }
      refreshDirtyBanner();
    });

    // Live dirty tracking & conditional controls
    const configPanel = document.getElementById('opentnc-config-panel');
    if (configPanel) {
      configPanel.addEventListener('input', () => {
        if (!client.isConnected) hasOfflineEdits = true;
        setActivePresetButton(null);
        updateSaveButtonLabel();
        updateConditionalControls();
        refreshDirtyBanner();
      });
      configPanel.addEventListener('change', () => {
        if (!client.isConnected) hasOfflineEdits = true;
        setActivePresetButton(null);
        updateSaveButtonLabel();
        updateConditionalControls();
        refreshDirtyBanner();
      });
    }

    factoryDefaultsState = readFormState();
    sectionTracker =
      typeof createSectionDirtyTracker === 'function'
        ? createSectionDirtyTracker('#opentnc-config-panel')
        : null;
    sectionTracker?.snapshot();
    stickySaveBar =
      typeof createStickySaveBar === 'function'
        ? createStickySaveBar({
            barId: 'opentnc-sticky-save-bar',
            targetPanelSelector: '#opentnc-actions-panel',
            saveButtonId: 'btn-cfg-save',
          })
        : null;
    setUiEnabled(false);
    updateSaveButtonLabel();
    window.resetOpenTncFilesView?.();

    client.onConnectionChange((connected) => {
      if (!connected) {
        resetDisconnectedState();
      }
    });

    document.getElementById('tab-opentnc-config')?.addEventListener('click', async () => {
      if (client.isConnected && !loadedState && !isBusy) {
        try {
          isBusy = true;
          setUiEnabled(false);
          setCfgStatusPill('Loading...', 'ready');
          if (typeof window.stopOpenTncTestSession === 'function') {
            await window.stopOpenTncTestSession();
          }
          await loadConfigFromDevice();
        } catch (err) {
          showCfgAlert('error', err.message || String(err));
        } finally {
          isBusy = false;
          setUiEnabled(client.isConnected);
        }
      }
    });

    if (hasConfigUrlParameters()) {
      applyUrlParameters();
      hasOfflineEdits = true;
      showCfgAlert(
        'info',
        'Shareable configuration link loaded. Review or edit settings below, then connect your OpenTNC to apply or save.'
      );
    }
  });
})();
