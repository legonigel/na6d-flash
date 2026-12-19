// OpenTNC Web Test & Diagnostic Utility
// Drives OpenTNC's built-in cmd: test/calibration commands over Web Serial.
/* global OpenTncSerialClient, getSharedOpenTncClient, trackPostHog, trackException */

(() => {
  const client = getSharedOpenTncClient();

  let isBusy = false;
  let pttModeActive = false; // true when CALibrate PTT/tone is active
  let testPacketsActive = false;
  let testWaveformActive = false;
  let lampTestActive = false;
  let g3ruhSupported = false;
  let currentMycall = '';
  let priorModeBeforeTest = null;
  let spacebarHeld = false;
  let pttPressActive = false;
  let terminalBuffer = '';

  const els = {};

  function showAlert(el, type, message) {
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'alert-box error details-form-row';
      return;
    }
    el.hidden = false;
    el.className = `alert-box ${type} details-form-row`;
    el.textContent = message;
  }

  function setStatusPill(el, text, state) {
    if (!el) return;
    el.textContent = text;
    el.className =
      'status-pill ' +
      (state === 'connected'
        ? 'status-connected'
        : state === 'disconnected'
          ? 'status-disconnected'
          : 'status-ready');
  }

  function appendTerminal(text) {
    if (!els.serialTerminal || !text) return;
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (
      terminalBuffer === '' &&
      els.serialTerminal.textContent.includes('--- Serial Terminal Disconnected ---')
    ) {
      terminalBuffer = '';
    }
    terminalBuffer += normalized;
    if (terminalBuffer.length > 24000) {
      terminalBuffer = terminalBuffer.slice(-16000);
    }
    els.serialTerminal.textContent = terminalBuffer;
    els.serialTerminal.scrollTop = els.serialTerminal.scrollHeight;
  }

  function clearTerminal() {
    terminalBuffer = '';
    if (els.serialTerminal) {
      els.serialTerminal.textContent = client.isConnected
        ? '--- Connected to OpenTNC ---\n'
        : '--- Serial Terminal Disconnected ---';
    }
  }

  function updateTxIndicator(active) {
    if (els.indicatorTxDot) {
      els.indicatorTxDot.classList.toggle('active', active);
    }
    if (els.btnPttTrigger) {
      els.btnPttTrigger.classList.toggle('tx-active', active && pttModeActive);
      if (pttModeActive && active) {
        els.btnPttTrigger.textContent = els.checkPttToggle?.checked
          ? 'PTT LOCKED (CLICK TO STOP)'
          : 'TRANSMITTING (RELEASE TO STOP)';
      } else {
        els.btnPttTrigger.textContent = 'PRESS TO TALK & SEND TONE';
      }
    }
    if (els.btnTestPackets) {
      els.btnTestPackets.textContent = testPacketsActive
        ? 'Stop Test Packets'
        : 'Start Test Packets';
      els.btnTestPackets.classList.toggle('btn-danger', testPacketsActive);
      els.btnTestPackets.classList.toggle('btn-secondary', !testPacketsActive);
    }
    if (els.btnTestWaveform) {
      els.btnTestWaveform.textContent = testWaveformActive
        ? 'Stop G3RUH Test Waveform'
        : 'Start G3RUH Test Waveform';
      els.btnTestWaveform.classList.toggle('btn-danger', testWaveformActive);
      els.btnTestWaveform.classList.toggle('btn-secondary', !testWaveformActive);
    }
  }

  function updateLampTestUi() {
    if (!els.btnLamptest) return;
    els.btnLamptest.textContent = lampTestActive ? 'Stop LED Lamp Test' : 'Start LED Lamp Test';
    els.btnLamptest.classList.toggle('btn-danger', lampTestActive);
    els.btnLamptest.classList.toggle('btn-primary', !lampTestActive);
  }

  function syncUiState() {
    const connected = client.isConnected;
    const txRunning = pttModeActive || testPacketsActive || testWaveformActive;

    if (els.btnConnect) {
      els.btnConnect.textContent = connected ? 'Disconnect OpenTNC' : 'Connect OpenTNC';
      els.btnConnect.classList.toggle('btn-danger', connected);
      els.btnConnect.classList.toggle('btn-primary', !connected);
      els.btnConnect.disabled = isBusy || !('serial' in navigator);
    }

    setStatusPill(
      els.pttStatus,
      connected ? (txRunning ? 'Transmitting' : 'Connected') : 'Disconnected',
      connected ? 'connected' : 'disconnected'
    );
    setStatusPill(
      els.rxStatus,
      connected ? (els.checkRxMonitor?.checked ? 'Monitoring' : 'Connected') : 'Disconnected',
      connected ? 'connected' : 'disconnected'
    );
    setStatusPill(
      els.consoleStatus,
      connected ? 'Connected' : 'Disconnected',
      connected ? 'connected' : 'disconnected'
    );

    if (els.selectCalTone) els.selectCalTone.disabled = !connected || isBusy;
    if (els.selectCalMod) els.selectCalMod.disabled = !connected || isBusy;
    if (els.btnPttTrigger) {
      els.btnPttTrigger.disabled = !connected || isBusy || testPacketsActive || testWaveformActive;
    }
    if (els.btnTestPackets) {
      els.btnTestPackets.disabled = !connected || isBusy || pttModeActive || testWaveformActive;
    }
    if (els.btnTestWaveform) {
      els.btnTestWaveform.disabled = !connected || isBusy || pttModeActive || testPacketsActive;
    }
    if (els.groupTestWaveform) {
      els.groupTestWaveform.hidden = !connected || !g3ruhSupported;
    }

    if (els.btnLamptest) els.btnLamptest.disabled = !connected || isBusy || txRunning;
    if (els.checkRxMonitor) els.checkRxMonitor.disabled = !connected || isBusy || txRunning;
    if (els.btnRefreshStats) els.btnRefreshStats.disabled = !connected || isBusy || txRunning;

    if (els.btnConsoleCtrlC) els.btnConsoleCtrlC.disabled = !connected;
    if (els.btnConsoleHelp) els.btnConsoleHelp.disabled = !connected || txRunning;
    if (els.inputSerialCmd) {
      els.inputSerialCmd.disabled = !connected || txRunning;
      els.inputSerialCmd.placeholder = txRunning
        ? 'Stop active TX test to send commands...'
        : 'Type OpenTNC command (e.g. display, help, mycall)...';
    }
    if (els.btnSendSerialCmd) els.btnSendSerialCmd.disabled = !connected || txRunning;

    updateTxIndicator(txRunning);
    updateLampTestUi();
    renderTestDeviceInfo();
  }

  function renderTestDeviceInfo() {
    if (!els.deviceInfo) return;
    if (!client.isConnected) {
      els.deviceInfo.hidden = true;
      els.deviceInfo.textContent = '';
      return;
    }
    const firmwareLabel = OpenTncSerialClient.formatVersion(client.deviceVersionInfo);
    const parts = [
      firmwareLabel ? `Firmware: ${firmwareLabel}` : null,
      currentMycall ? `Callsign: ${currentMycall}` : null,
    ].filter(Boolean);
    if (parts.length === 0) {
      els.deviceInfo.hidden = true;
      els.deviceInfo.textContent = '';
      return;
    }
    els.deviceInfo.textContent = `Connected OpenTNC — ${parts.join(' | ')}`;
    els.deviceInfo.hidden = false;
  }

  function renderStatsBox(displayOut) {
    if (!els.statsBox) return;
    if (!displayOut) {
      els.statsBox.textContent = 'Connect to an OpenTNC to inspect packet counters.';
      return;
    }
    const statLines = [];
    const lines = displayOut.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(Heap |Total frames|FX\.25 |Frames digipeated|Deflate |Inflate )/i.test(line)) {
        statLines.push(line);
      }
    }
    if (statLines.length === 0) {
      els.statsBox.textContent = 'No non-zero packet or FX.25 counters reported yet.';
    } else {
      els.statsBox.textContent = statLines.join('\n');
    }
  }

  async function inspectDeviceForTest() {
    if (!client.isConnected || client.activeSession !== 'idle') return;
    try {
      if (!client.versionChecked) {
        await client.detectVersion();
      }
      const displayOut = await client.sendCommand('display', { timeoutMs: 4000 });
      const lines = displayOut.split(/\r?\n/);
      g3ruhSupported = false;
      currentMycall = '';
      let monitorEnabled = false;

      for (const rawLine of lines) {
        const line = rawLine.trim();
        const myMatch = line.match(/^MYcall\s+(?:is\s+)?(.+)$/i);
        if (myMatch) {
          currentMycall = myMatch[1].trim();
        }
        if (/^BAUD\s+/i.test(line)) {
          g3ruhSupported = true;
        }
        const monMatch = line.match(/^Monitor\s+(?:is\s+)?(on|off)$/i);
        if (monMatch) {
          monitorEnabled = monMatch[1].toLowerCase() === 'on';
        }
      }

      if (els.checkRxMonitor) {
        els.checkRxMonitor.checked = monitorEnabled;
      }
      renderStatsBox(displayOut);
    } catch {
      // Non-fatal; user can still use console and calibration
    }
    syncUiState();
  }

  async function connectTestInterface() {
    if (isBusy) return;
    showAlert(els.pttAlert, null, '');
    showAlert(els.rxAlert, null, '');
    showAlert(els.serialAlert, null, '');

    if (client.isConnected) {
      await stopAnyActiveTestSession();
      if (lampTestActive && client.isConnected) {
        await client.sendCommand('lamptest off', { timeoutMs: 1500 }).catch(() => {});
        lampTestActive = false;
      }
      await client.disconnect();
      syncUiState();
      return;
    }

    if (!('serial' in navigator)) {
      showAlert(els.pttAlert, 'error', 'Web Serial is not supported in this browser.');
      return;
    }

    try {
      isBusy = true;
      syncUiState();
      setStatusPill(els.pttStatus, 'Connecting...', 'ready');

      await client.connect();
      await client.enterCommandMode(() => {
        setStatusPill(els.pttStatus, 'Escaping mode...', 'ready');
      });

      clearTerminal();
      await inspectDeviceForTest();
      trackPostHog('opentnc_test_connect_success', {
        firmware_version: client.deviceVersionInfo?.version || 'unknown',
      });
    } catch (err) {
      await client.disconnect();
      if (err?.name === 'NotFoundError') {
        showAlert(
          els.pttAlert,
          'warning',
          `No serial port selected. ${getOsConnectionHint('serial')}`
        );
      } else if (err?.name === 'SecurityError' || err?.name === 'NetworkError') {
        trackException(err, { module: 'opentnc_test', action: 'connect' });
        showAlert(
          els.pttAlert,
          'error',
          `${err.message || String(err)} ${getOsConnectionHint('serial')}`
        );
      } else {
        trackException(err, { module: 'opentnc_test', action: 'connect' });
        showAlert(els.pttAlert, 'error', err.message || String(err));
      }
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  function hasValidMycall() {
    return Boolean(currentMycall && currentMycall.toUpperCase() !== 'NOCALL');
  }

  function requireMycallAlert() {
    if (hasValidMycall()) return true;
    showAlert(
      els.pttAlert,
      'warning',
      'MYCALL is not set. Set your callsign in Configure OpenTNC before transmitting.'
    );
    return false;
  }

  function getCalibrateToneByte() {
    const val = els.selectCalTone?.value || 'alt';
    if (val === 'low') return 'L';
    if (val === 'high') return 'H';
    return '\r';
  }

  async function startCalibrateTx() {
    if (!client.isConnected || isBusy || client.activeSession !== 'idle') return;
    showAlert(els.pttAlert, null, '');
    if (!requireMycallAlert()) return;
    try {
      isBusy = true;
      client.setActiveSession('calibrate');
      pttModeActive = true;
      syncUiState();

      await client.writeText('calibrate\r');
      await client.monitor.waitFor('Enter: control-C to exit', 1500);

      // Send the tone byte first so CALibrate enters sending=true; console.c only
      // applies '0'/'1' modulator switches (via restart_needed) while sending is active.
      await client.writeText(getCalibrateToneByte());

      const modVal = els.selectCalMod?.value || '';
      if (modVal === '0' || modVal === '1') {
        await new Promise((r) => setTimeout(r, 40));
        await client.writeText(modVal);
      }
      trackPostHog('opentnc_test_calibrate_start', { tone: els.selectCalTone?.value });
    } catch (err) {
      pttModeActive = false;
      client.setActiveSession('idle');
      showAlert(els.pttAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function stopCalibrateTx() {
    if (!pttModeActive) return;
    pttModeActive = false;
    try {
      if (client.isConnected) {
        await client.writeBytes([0x03]); // Ctrl-C exits CALibrate and releases PTT
        await client.monitor.waitFor('cmd:', 1500);
      }
    } catch {
      // Ignore errors if port disconnected
    } finally {
      client.setActiveSession('idle');
      syncUiState();
    }
  }

  async function handlePttPress() {
    if (!client.isConnected || isBusy) return;
    if (!pttModeActive && !requireMycallAlert()) return;
    if (els.checkPttToggle?.checked) {
      if (pttModeActive) {
        await stopCalibrateTx();
      } else {
        await startCalibrateTx();
      }
      return;
    }
    if (!pttModeActive) {
      pttPressActive = true;
      await startCalibrateTx();
    }
  }

  async function handlePttRelease() {
    if (els.checkPttToggle?.checked) return;
    if (pttPressActive || pttModeActive) {
      pttPressActive = false;
      await stopCalibrateTx();
    }
  }

  async function toggleTestPackets() {
    if (!client.isConnected || isBusy) return;
    showAlert(els.pttAlert, null, '');

    if (testPacketsActive) {
      await stopStreamingTestCommand('testpackets');
      return;
    }

    if (!requireMycallAlert()) return;

    try {
      isBusy = true;
      const modeOut = await client.sendCommand('mode');
      const modeMatch = modeOut.match(/MODE\s+(Normal|Expert)/i);
      priorModeBeforeTest = modeMatch ? modeMatch[1] : null;
      if (priorModeBeforeTest && priorModeBeforeTest.toLowerCase() !== 'expert') {
        await client.sendCommand('mode expert');
      }

      client.setActiveSession('testpackets');
      testPacketsActive = true;
      await client.writeText('testpackets\r');
      trackPostHog('opentnc_test_packets_start');
    } catch (err) {
      testPacketsActive = false;
      client.setActiveSession('idle');
      showAlert(els.pttAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function toggleTestWaveform() {
    if (!client.isConnected || isBusy) return;
    showAlert(els.pttAlert, null, '');

    if (testWaveformActive) {
      await stopStreamingTestCommand('testwaveform');
      return;
    }

    if (!requireMycallAlert()) return;

    try {
      isBusy = true;
      const modeOut = await client.sendCommand('mode');
      const modeMatch = modeOut.match(/MODE\s+(Normal|Expert)/i);
      priorModeBeforeTest = modeMatch ? modeMatch[1] : null;
      if (priorModeBeforeTest && priorModeBeforeTest.toLowerCase() !== 'expert') {
        await client.sendCommand('mode expert');
      }

      client.setActiveSession('testwaveform');
      testWaveformActive = true;
      await client.writeText('testwaveform\r');
      trackPostHog('opentnc_test_waveform_start');
    } catch (err) {
      testWaveformActive = false;
      client.setActiveSession('idle');
      showAlert(els.pttAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function stopStreamingTestCommand(which) {
    if (which === 'testpackets') testPacketsActive = false;
    if (which === 'testwaveform') testWaveformActive = false;

    try {
      if (client.isConnected) {
        await client.writeText('\r');
        await client.monitor.waitFor('cmd:', 2000);
        if (priorModeBeforeTest && priorModeBeforeTest.toLowerCase() !== 'expert') {
          await client.sendCommand(`mode ${priorModeBeforeTest.toLowerCase()}`).catch(() => {});
        }
      }
    } catch {
      // Ignore disconnect errors
    } finally {
      priorModeBeforeTest = null;
      client.setActiveSession('idle');
      syncUiState();
    }
  }

  async function stopAnyActiveTestSession() {
    if (pttModeActive) {
      await stopCalibrateTx();
    }
    if (testPacketsActive) {
      await stopStreamingTestCommand('testpackets');
    }
    if (testWaveformActive) {
      await stopStreamingTestCommand('testwaveform');
    }
  }

  async function toggleLampTest() {
    if (!client.isConnected || isBusy) return;
    showAlert(els.rxAlert, null, '');
    try {
      isBusy = true;
      syncUiState();
      const target = !lampTestActive;
      await client.sendCommand(`lamptest ${target ? 'on' : 'off'}`);
      lampTestActive = target;
      trackPostHog('opentnc_test_lamptest', { active: target });
    } catch (err) {
      showAlert(els.rxAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function toggleRxMonitor() {
    if (!client.isConnected || isBusy || !els.checkRxMonitor) return;
    showAlert(els.rxAlert, null, '');
    const desired = els.checkRxMonitor.checked;
    try {
      isBusy = true;
      syncUiState();
      await client.sendCommand(`monitor ${desired ? 'on' : 'off'}`);
      trackPostHog('opentnc_test_monitor', { enabled: desired });
    } catch (err) {
      els.checkRxMonitor.checked = !desired;
      showAlert(els.rxAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function refreshStats() {
    if (!client.isConnected || isBusy) return;
    showAlert(els.rxAlert, null, '');
    try {
      isBusy = true;
      syncUiState();
      const displayOut = await client.sendCommand('display', { timeoutMs: 4000 });
      renderStatsBox(displayOut);
    } catch (err) {
      showAlert(els.rxAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function sendSerialConsoleCommand() {
    if (
      !client.isConnected ||
      !els.inputSerialCmd ||
      pttModeActive ||
      testPacketsActive ||
      testWaveformActive
    ) {
      return;
    }
    const text = els.inputSerialCmd.value;
    let suffix = '';
    if (els.checkSendCr?.checked) suffix += '\r';
    if (els.checkSendLf?.checked) suffix += '\n';
    try {
      await client.writeText(text + suffix);
      els.inputSerialCmd.value = '';
    } catch (err) {
      showAlert(els.serialAlert, 'error', err.message || String(err));
    }
  }

  function isTestTabActive() {
    return els.testPanel?.classList.contains('active');
  }

  document.addEventListener('DOMContentLoaded', () => {
    els.testPanel = document.getElementById('opentnc-test-panel');
    els.warningBanner = document.getElementById('opentnc-test-unsupported-warning');

    els.pttStatus = document.getElementById('opentnc-test-ptt-status');
    els.pttAlert = document.getElementById('opentnc-test-ptt-alert');
    els.deviceInfo = document.getElementById('opentnc-test-device-info');
    els.selectCalTone = document.getElementById('select-opentnc-cal-tone');
    els.selectCalMod = document.getElementById('select-opentnc-cal-mod');
    els.btnConnect = document.getElementById('btn-opentnc-test-connect');
    els.btnPttTrigger = document.getElementById('btn-opentnc-ptt-trigger');
    els.checkPttToggle = document.getElementById('check-opentnc-ptt-toggle');
    els.indicatorTxDot = document.getElementById('indicator-opentnc-tx-dot');
    els.btnTestPackets = document.getElementById('btn-opentnc-test-packets');
    els.groupTestWaveform = document.getElementById('group-opentnc-test-waveform');
    els.btnTestWaveform = document.getElementById('btn-opentnc-test-waveform');

    els.rxStatus = document.getElementById('opentnc-test-rx-status');
    els.rxAlert = document.getElementById('opentnc-test-rx-alert');
    els.btnLamptest = document.getElementById('btn-opentnc-lamptest');
    els.checkRxMonitor = document.getElementById('check-opentnc-rx-monitor');
    els.btnRefreshStats = document.getElementById('btn-opentnc-refresh-stats');
    els.statsBox = document.getElementById('opentnc-test-stats');

    els.consoleStatus = document.getElementById('opentnc-serial-console-status');
    els.serialAlert = document.getElementById('opentnc-serial-alert');
    els.serialTerminal = document.getElementById('opentnc-serial-terminal');
    els.btnConsoleCtrlC = document.getElementById('btn-opentnc-console-ctrlc');
    els.btnConsoleHelp = document.getElementById('btn-opentnc-console-help');
    els.btnClearConsole = document.getElementById('btn-opentnc-clear-console');
    els.inputSerialCmd = document.getElementById('input-opentnc-serial-cmd');
    els.btnSendSerialCmd = document.getElementById('btn-opentnc-send-serial-cmd');
    els.checkSendCr = document.getElementById('check-opentnc-send-cr');
    els.checkSendLf = document.getElementById('check-opentnc-send-lf');

    if (els.warningBanner && !('serial' in navigator)) {
      els.warningBanner.hidden = false;
    }

    window.getOpenTncTestDiagnostics = () => ({
      mycall: currentMycall || '',
      g3ruhSupported,
      statsText: els.statsBox?.textContent?.trim() || '',
      consoleTail: terminalBuffer ? terminalBuffer.split('\n').slice(-30).join('\n') : '',
    });

    // Stream incoming serial data to console terminal
    client.onData((chunk) => {
      appendTerminal(chunk);
      if (
        !isBusy &&
        (testPacketsActive || testWaveformActive) &&
        /(?:^|\n)cmd:\s*$/.test(terminalBuffer)
      ) {
        testPacketsActive = false;
        testWaveformActive = false;
        priorModeBeforeTest = null;
        client.setActiveSession('idle');
        syncUiState();
      }
    });

    // React to shared serial connection changes (e.g. from Configure OpenTNC tab)
    client.onConnectionChange((connected) => {
      if (!connected) {
        pttModeActive = false;
        testPacketsActive = false;
        testWaveformActive = false;
        lampTestActive = false;
        priorModeBeforeTest = null;
        pttPressActive = false;
        spacebarHeld = false;
        renderStatsBox(null);
        appendTerminal('\n--- Serial Terminal Disconnected ---\n');
      } else {
        clearTerminal();
        if (isTestTabActive()) {
          inspectDeviceForTest();
        }
      }
      syncUiState();
    });

    // When switching to the Test Interface tab while already connected, refresh device info
    document.getElementById('tab-opentnc-test')?.addEventListener('click', () => {
      if (client.isConnected && client.activeSession === 'idle') {
        inspectDeviceForTest();
      }
      syncUiState();
    });

    els.btnConnect?.addEventListener('click', connectTestInterface);

    // Momentary / Toggle PTT button
    els.btnPttTrigger?.addEventListener('mousedown', handlePttPress);
    els.btnPttTrigger?.addEventListener('touchstart', (e) => {
      e.preventDefault();
      handlePttPress();
    });
    window.addEventListener('mouseup', () => {
      if (pttPressActive) handlePttRelease();
    });
    window.addEventListener('touchend', () => {
      if (pttPressActive) handlePttRelease();
    });

    // Spacebar PTT shortcut when Test Interface tab is active
    document.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' || e.repeat) return;
      if (!isTestTabActive() || !client.isConnected || isBusy) return;
      if (testPacketsActive || testWaveformActive) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;

      e.preventDefault();
      if (!spacebarHeld) {
        spacebarHeld = true;
        handlePttPress();
      }
    });

    document.addEventListener('keyup', (e) => {
      if (e.code !== 'Space') return;
      if (spacebarHeld) {
        spacebarHeld = false;
        handlePttRelease();
      }
    });

    // Live-update calibration tone/modulator if changed while CALibrate is active
    els.selectCalTone?.addEventListener('change', () => {
      if (pttModeActive && client.isConnected) {
        client.writeText(getCalibrateToneByte()).catch(() => {});
      }
    });
    els.selectCalMod?.addEventListener('change', () => {
      const val = els.selectCalMod.value;
      if (pttModeActive && client.isConnected && (val === '0' || val === '1')) {
        client.writeText(val).catch(() => {});
      }
    });

    els.btnTestPackets?.addEventListener('click', toggleTestPackets);
    els.btnTestWaveform?.addEventListener('click', toggleTestWaveform);
    els.btnLamptest?.addEventListener('click', toggleLampTest);
    els.checkRxMonitor?.addEventListener('change', toggleRxMonitor);
    els.btnRefreshStats?.addEventListener('click', refreshStats);

    els.btnConsoleCtrlC?.addEventListener('click', () => {
      if (pttModeActive) {
        stopCalibrateTx();
      } else if (testPacketsActive) {
        stopStreamingTestCommand('testpackets');
      } else if (testWaveformActive) {
        stopStreamingTestCommand('testwaveform');
      } else if (client.isConnected) {
        client.writeBytes([0x03]).catch(() => {});
      }
    });
    els.btnConsoleHelp?.addEventListener('click', () => {
      if (client.isConnected) {
        client.writeText('help\r').catch(() => {});
      }
    });
    els.btnClearConsole?.addEventListener('click', clearTerminal);
    els.btnSendSerialCmd?.addEventListener('click', sendSerialConsoleCommand);
    els.inputSerialCmd?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendSerialConsoleCommand();
      }
    });

    // Fail-safe: drop PTT if tab is closed or hidden while momentary PTT is held
    window.addEventListener('blur', () => {
      if (spacebarHeld || pttPressActive) {
        spacebarHeld = false;
        handlePttRelease();
      }
    });
    window.addEventListener('pagehide', () => {
      if (client.isConnected && client.activeSession !== 'idle') {
        client.writeBytes([0x03]).catch(() => {});
      }
    });

    syncUiState();
  });

  window.stopOpenTncTestSession = stopAnyActiveTestSession;
})();
