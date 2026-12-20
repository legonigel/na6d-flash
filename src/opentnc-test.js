// OpenTNC Web Test & Diagnostic Utility
// Drives OpenTNC's built-in cmd: test/calibration commands over Web Serial.
/* global OpenTncSerialClient, getSharedOpenTncClient, trackPostHog, trackException */

(() => {
  const client = getSharedOpenTncClient();

  let isBusy = false;
  let pttModeActive = false; // true when Test tab CALibrate PTT/tone is active
  let calRxMonitorActive = false; // true when Calibrate wizard RX monitor (idle CALibrate) is active
  let calTxWizardActive = false; // true when Calibrate wizard TX tone is active
  let testPacketsActive = false;
  let testWaveformActive = false;
  let lampTestActive = false;
  let linkConnected = false;
  let converseActive = false;
  let g3ruhSupported = false;
  let currentMycall = '';
  let priorModeBeforeTest = null;
  let spacebarHeld = false;
  let pttPressActive = false;
  let terminalBuffer = '';
  let wizardStep = 1;
  let wizardTxMethod = 'bessel';
  let calCountdownTimer = null;
  let calCountdownDeadline = 0;
  let stopSessionPromise = null;
  let isTransitioningStep = false;

  const RX_GUIDES = {
    active: {
      heading: 'Active RX Amp (v3.x Active)',
      steps: [
        'Turn the RX pot fully counterclockwise (minimum gain).',
        'Click Enter RX Monitor, then open your radio squelch.',
        'Turn the RX pot clockwise until the leftmost RUN LED clips (fast/solid red), then back off slightly until it returns to a slow 1 Hz blink (once per second).',
      ],
    },
    none: {
      heading: 'No RX Pot (NA6D OpenTNC)',
      steps: [
        'Click Enter RX Monitor, then open your radio squelch.',
        'Watch the leftmost RUN LED: if it flashes fast or stays solid (red on RGB builds), lower your radio audio output until it returns to a slow 1 Hz blink (once per second).',
      ],
    },
    passive: {
      heading: 'Passive RX Pot (v1.x–3.x Passive)',
      steps: [
        'Turn the RX pot fully clockwise (max).',
        'Click Enter RX Monitor, then open your radio squelch.',
        'If the leftmost RUN LED clips (fast/solid red), back off the RX pot or radio volume until it returns to a slow 1 Hz blink (once per second).',
      ],
    },
  };

  const TX_BALLPARK_GUIDES = {
    9600: {
      heading: '9600-baud TX Circuit (5 kΩ Multi-Turn Pot)',
      steps: [
        'Turn the TX pot all the way down first.',
        'For 1200-baud mic/DIN inputs, ½ to 1 turn up on a multi-turn pot is typical (9600-baud direct modulator drive requires a higher level).',
      ],
    },
    1200: {
      heading: '1200-baud TX Circuit (NA6D Default: 50 mVpp)',
      steps: [
        'NA6D units ship pre-calibrated to 50 mVpp — test as-is before touching the TX pot.',
        'If adjusting from scratch (DIY build), turn the TX pot all the way down, then bring it up slowly toward ~40% of range (40–60 mVpp).',
      ],
    },
  };

  const TX_METHOD_GUIDES = {
    bessel: {
      heading: 'Bessel-Null (SDR, Analyzer, or Second SSB/CW Radio)',
      steps: [
        'Use a sense antenna (never connect TX directly to test gear). Set SDR/analyzer to 10 kHz span and ≤100 Hz RBW — OR tune a second radio in SSB/CW slightly off-frequency to hear a steady carrier tone.',
        'Click START TX CALIBRATION TONE below (1200 Hz).',
        'Adjust the TX pot until the center carrier peak (or SSB beat note) drops to its first deep null (2.87 kHz deviation), or nudge slightly up for ~3.0 kHz.',
        'Click STOP TX CALIBRATION TONE.',
      ],
      note: 'TinySA’s narrowest RBW is too wide for this null; use an SDR or SSB/CW radio instead.',
    },
    earDistort: {
      heading: 'Distortion Check (Second FM Radio)',
      steps: [
        'Tune a second FM radio to your packet frequency.',
        'Click START TX CALIBRATION TONE below (2200 Hz).',
        'Listen for clean audio: if it sounds harsh or distorted, turn the TX pot down until clean (if setting from scratch, turn up until distortion starts, then back well off).',
        'Click STOP TX CALIBRATION TONE.',
      ],
    },
    earLoudness: {
      heading: 'Loudness Match (Second FM Radio or Scope)',
      steps: [
        'Tune a second FM radio to your frequency to compare against local packet stations.',
        'Click START TX CALIBRATION TONE below (1200 / 2200 Hz).',
        'Adjust the TX pot only if needed so loudness matches local stations (or match peak-to-peak voltage on a scope), then click STOP TX CALIBRATION TONE.',
      ],
    },
    meter: {
      heading: 'Deviation Meter / Service Monitor',
      steps: [
        'Transmit into a dummy load coupled to your deviation meter.',
        'Click START TX CALIBRATION TONE below (1200 / 2200 Hz).',
        'Verify 2.5–3.5 kHz FM deviation (adjusting the TX pot only if needed), then click STOP TX CALIBRATION TONE.',
      ],
    },
  };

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

  function syncConnectUi(connected) {
    [els.btnConnect, els.btnCalConnect].filter(Boolean).forEach((btn) => {
      btn.textContent = connected ? 'Disconnect OpenTNC' : 'Connect OpenTNC';
      btn.classList.toggle('btn-danger', connected);
      btn.classList.toggle('btn-primary', !connected);
      btn.disabled = isBusy || !('serial' in navigator);
    });
  }

  function syncCalibrateWizardUi(connected, calActive, txRunning) {
    setStatusPill(
      els.calStatus,
      connected
        ? calTxWizardActive
          ? 'Transmitting'
          : calRxMonitorActive
            ? 'RX Monitor'
            : 'Connected'
        : 'Disconnected',
      connected ? 'connected' : 'disconnected'
    );

    if (els.calStep1ConnectHint) els.calStep1ConnectHint.hidden = connected;

    if (els.btnCalRxToggle) {
      els.btnCalRxToggle.disabled =
        !connected ||
        isBusy ||
        pttModeActive ||
        calTxWizardActive ||
        testPacketsActive ||
        testWaveformActive;
      els.btnCalRxToggle.textContent = calRxMonitorActive
        ? 'Exit RX Monitor (Stop CALibrate)'
        : 'Enter RX Monitor (CALibrate)';
      els.btnCalRxToggle.classList.toggle('btn-danger', calRxMonitorActive);
      els.btnCalRxToggle.classList.toggle('btn-primary', !calRxMonitorActive);
    }
    if (els.indicatorCalRxDot) {
      els.indicatorCalRxDot.classList.toggle('active', calRxMonitorActive);
    }
    if (els.calRxStateLabel) {
      els.calRxStateLabel.textContent = calRxMonitorActive
        ? 'RX Monitor Active (CALibrate idle — watch leftmost RUN LED)'
        : 'RX Monitor Inactive';
    }

    if (els.selectCalWizardMod) {
      els.selectCalWizardMod.disabled = !connected || isBusy;
    }
    if (els.btnCalTxToggle) {
      els.btnCalTxToggle.disabled =
        !connected ||
        isBusy ||
        pttModeActive ||
        calRxMonitorActive ||
        testPacketsActive ||
        testWaveformActive;
      els.btnCalTxToggle.classList.toggle('tx-active', calTxWizardActive);
      els.btnCalTxToggle.textContent = calTxWizardActive
        ? 'STOP TX CALIBRATION TONE'
        : 'START TX CALIBRATION TONE';
    }
    if (els.indicatorCalTxDot) {
      els.indicatorCalTxDot.classList.toggle('active', calTxWizardActive);
    }
    if (els.calTxStateLabel) {
      els.calTxStateLabel.textContent = calTxWizardActive ? 'TX Active (CALibrate)' : 'TX Idle';
    }

    document.querySelectorAll('.cal-step-pill').forEach((pill) => {
      const stepNum = Number(pill.dataset.calStep);
      pill.disabled = isBusy || isTransitioningStep || (!connected && stepNum > 1);
    });
    if (els.btnCalStep1Next) {
      els.btnCalStep1Next.disabled = !connected || isBusy || isTransitioningStep;
    }
    if (els.btnCalStep2Back) els.btnCalStep2Back.disabled = isBusy || isTransitioningStep;
    if (els.btnCalStep2Next) els.btnCalStep2Next.disabled = isBusy || isTransitioningStep;
    if (els.btnCalStep3Back) els.btnCalStep3Back.disabled = isBusy || isTransitioningStep;
    if (els.btnCalStep3Next) els.btnCalStep3Next.disabled = isBusy || isTransitioningStep;
    if (els.btnCalRestart) els.btnCalRestart.disabled = isBusy || isTransitioningStep;

    void calActive;
    void txRunning;
  }

  function syncTestTabUi(connected, calActive, txRunning) {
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
      els.btnPttTrigger.disabled =
        !connected ||
        isBusy ||
        calRxMonitorActive ||
        calTxWizardActive ||
        testPacketsActive ||
        testWaveformActive;
    }
    if (els.btnTestPackets) {
      els.btnTestPackets.disabled = !connected || isBusy || calActive || testWaveformActive;
    }
    if (els.btnTestWaveform) {
      els.btnTestWaveform.disabled = !connected || isBusy || calActive || testPacketsActive;
    }
    if (els.groupTestWaveform) {
      els.groupTestWaveform.hidden = !connected || !g3ruhSupported;
    }

    if (els.btnLamptest) els.btnLamptest.disabled = !connected || isBusy || calActive || txRunning;
    if (els.checkRxMonitor)
      els.checkRxMonitor.disabled = !connected || isBusy || calActive || txRunning;
    if (els.btnRefreshStats)
      els.btnRefreshStats.disabled = !connected || isBusy || calActive || txRunning;

    if (els.btnConsoleCtrlC) els.btnConsoleCtrlC.disabled = !connected;
    if (els.btnConsoleHelp)
      els.btnConsoleHelp.disabled = !connected || calActive || txRunning || converseActive;
    if (els.inputSerialCmd) {
      els.inputSerialCmd.disabled = !connected || calActive || txRunning;
      els.inputSerialCmd.placeholder =
        calActive || txRunning
          ? 'Stop active TX/CALibrate test to send commands...'
          : converseActive
            ? 'Type message to send in Converse mode (Ctrl-C to exit)...'
            : 'Type OpenTNC command (e.g. display, help, mycall)...';
    }
    if (els.btnSendSerialCmd) els.btnSendSerialCmd.disabled = !connected || calActive || txRunning;
  }

  function syncLinkQuickTestUi(connected, calActive, txRunning) {
    const blocked = !connected || isBusy || calActive || txRunning;
    setStatusPill(
      els.linkStatus,
      !connected
        ? 'Disconnected'
        : converseActive
          ? 'Converse Mode'
          : linkConnected
            ? 'Link Connected'
            : 'Ready (cmd:)',
      !connected ? 'disconnected' : linkConnected || converseActive ? 'ready' : 'connected'
    );

    const connInputBlocked = blocked || linkConnected || converseActive;
    [
      els.inputConnTarget,
      els.inputConnVia,
      els.checkConnV22,
      els.inputConnMaxframe,
      els.inputConnPaclen,
      els.inputConnRetries,
      els.inputConnFrack,
    ].forEach((el) => {
      if (el) el.disabled = connInputBlocked;
    });
    if (els.btnConnConnect) {
      els.btnConnConnect.disabled = connInputBlocked;
    }
    if (els.btnConnDisconnect) {
      els.btnConnDisconnect.disabled = blocked;
    }

    const cmdModeBlocked = blocked || converseActive;
    [els.inputEchoCall, els.btnEchoSet, els.btnEchoClear].forEach((el) => {
      if (el) el.disabled = cmdModeBlocked;
    });
    [els.inputUnprotoTo, els.inputUnprotoVia, els.inputUnprotoMsg, els.btnUnprotoSend].forEach(
      (el) => {
        if (el) el.disabled = cmdModeBlocked || linkConnected;
      }
    );

    if (els.btnConverseToggle) {
      els.btnConverseToggle.disabled = blocked;
      els.btnConverseToggle.textContent = converseActive
        ? 'Exit Converse Mode'
        : 'Enter Converse Mode';
      els.btnConverseToggle.classList.toggle('btn-danger', converseActive);
      els.btnConverseToggle.classList.toggle('btn-secondary', !converseActive);
    }
    if (els.linkQuickTestDetails && (linkConnected || converseActive)) {
      els.linkQuickTestDetails.open = true;
    }
  }

  function syncUiState() {
    const connected = client.isConnected;
    const calActive = pttModeActive || calRxMonitorActive || calTxWizardActive;
    const txRunning = pttModeActive || calTxWizardActive || testPacketsActive || testWaveformActive;

    syncConnectUi(connected);
    syncCalibrateWizardUi(connected, calActive, txRunning);
    syncTestTabUi(connected, calActive, txRunning);
    syncLinkQuickTestUi(connected, calActive, txRunning);

    updateTxIndicator(txRunning);
    updateLampTestUi();
    renderTestDeviceInfo();
  }

  function renderTestDeviceInfo() {
    const infoEls = [els.deviceInfo, els.calDeviceInfo].filter(Boolean);
    if (infoEls.length === 0) return;
    if (!client.isConnected) {
      infoEls.forEach((el) => {
        el.hidden = true;
        el.textContent = '';
      });
      return;
    }
    const firmwareLabel = OpenTncSerialClient.formatVersion(client.deviceVersionInfo);
    const parts = [
      firmwareLabel ? `Firmware: ${firmwareLabel}` : null,
      currentMycall ? `Callsign: ${currentMycall}` : null,
    ].filter(Boolean);
    infoEls.forEach((el) => {
      if (parts.length === 0) {
        el.hidden = true;
        el.textContent = '';
      } else {
        el.textContent = `Connected OpenTNC — ${parts.join(' | ')}`;
        el.hidden = false;
      }
    });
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
    if (!client.isConnected || client.activeSession !== 'idle' || isBusy) return;
    try {
      isBusy = true;
      syncUiState();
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

      try {
        const unprotoOut = await client.sendCommand('unproto', { timeoutMs: 2000 });
        const unprotoMatch = unprotoOut.match(/^(?:is|was)\s+(\S+)(?:\s+via\s+(.+))?$/im);
        if (unprotoMatch) {
          if (els.inputUnprotoTo && !els.inputUnprotoTo.value.trim()) {
            els.inputUnprotoTo.value = unprotoMatch[1].trim();
          }
          if (els.inputUnprotoVia && !els.inputUnprotoVia.value.trim() && unprotoMatch[2]) {
            els.inputUnprotoVia.value = unprotoMatch[2].trim().split(/\s+/).join(', ');
          }
        }
      } catch {
        // Non-fatal
      }

      if (isCalibrateTabActive() && !hasValidMycall()) {
        showAlert(
          els.calAlert,
          'warning',
          'MYCALL is currently NOCALL. Set your callsign in Configure OpenTNC before Step 3 (TX Calibration).'
        );
      } else if (isCalibrateTabActive() && hasValidMycall()) {
        showAlert(els.calAlert, null, '');
      }
    } catch {
      // Non-fatal; user can still use console and calibration
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function connectTestInterface(alertEl = els.pttAlert, statusEl = els.pttStatus) {
    if (isBusy) return;
    showAlert(els.pttAlert, null, '');
    showAlert(els.rxAlert, null, '');
    showAlert(els.serialAlert, null, '');
    showAlert(els.calAlert, null, '');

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
      showAlert(alertEl, 'error', 'Web Serial is not supported in this browser.');
      return;
    }

    try {
      isBusy = true;
      syncUiState();
      setStatusPill(statusEl, 'Connecting...', 'ready');

      await client.connect();
      await client.enterCommandMode(() => {
        setStatusPill(statusEl, 'Escaping mode...', 'ready');
      });

      clearTerminal();
      await inspectDeviceForTest();
      trackPostHog('opentnc_test_connect_success', {
        firmware_version: client.deviceVersionInfo?.version || 'unknown',
      });
    } catch (err) {
      await client.disconnect();
      if (err?.name === 'NotFoundError') {
        showAlert(alertEl, 'warning', `No serial port selected. ${getOsConnectionHint('serial')}`);
      } else if (err?.name === 'SecurityError' || err?.name === 'NetworkError') {
        trackException(err, { module: 'opentnc_test', action: 'connect' });
        showAlert(
          alertEl,
          'error',
          `${err.message || String(err)} ${getOsConnectionHint('serial')}`
        );
      } else {
        trackException(err, { module: 'opentnc_test', action: 'connect' });
        showAlert(alertEl, 'error', err.message || String(err));
      }
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  function hasValidMycall() {
    return Boolean(currentMycall && currentMycall.toUpperCase() !== 'NOCALL');
  }

  function requireMycallAlert(alertEl = els.pttAlert) {
    if (hasValidMycall()) return true;
    showAlert(
      alertEl,
      'warning',
      'MYCALL is not set. Set your callsign in Configure OpenTNC before transmitting.'
    );
    alertEl?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    return false;
  }

  function getCalibrateToneByte() {
    const val = els.selectCalTone?.value || 'alt';
    if (val === 'low') return 'L';
    if (val === 'high') return 'H';
    return '\r';
  }

  async function startCalibrateMode({
    alertEl,
    requireMycall,
    toneByte = null,
    modVal = '',
    countdownEl = null,
    setFlag,
    onSuccess,
  }) {
    if (!client.isConnected || isBusy || client.activeSession !== 'idle') return;
    showAlert(alertEl, null, '');
    if (requireMycall && !requireMycallAlert(alertEl)) return;
    try {
      isBusy = true;
      client.setActiveSession('calibrate');
      setFlag(true);
      syncUiState();

      client.monitor.clearBuffer();
      await client.writeText('calibrate\r');
      const promptRes = await client.monitor.waitFor('Enter: control-C to exit', 1500);
      if (!promptRes.matched) {
        throw new Error(
          'OpenTNC did not enter CALibrate mode. Ensure it is at cmd: and try again.'
        );
      }

      if (toneByte) {
        // Send the tone byte first so CALibrate enters sending=true; console.c only
        // applies '0'/'1' modulator switches (via restart_needed) while sending is active.
        await client.writeText(toneByte);
        if (modVal === '0' || modVal === '1') {
          await new Promise((r) => setTimeout(r, 40));
          await client.writeText(modVal);
        }
      }
      if (countdownEl) {
        startCalCountdown(countdownEl);
      }
      onSuccess?.();
    } catch (err) {
      setFlag(false);
      stopCalCountdown();
      client.setActiveSession('idle');
      showAlert(alertEl, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function stopCalibrateMode({ isActive, setFlag, stopCountdownFlag = false }) {
    if (!isActive()) return;
    setFlag(false);
    if (stopCountdownFlag) stopCalCountdown();
    try {
      isBusy = true;
      syncUiState();
      if (client.isConnected) {
        await client.writeBytes([0x03]); // Ctrl-C exits CALibrate and releases PTT
        await client.monitor.waitFor('cmd:', 1500);
      }
    } catch {
      // Ignore errors if port disconnected
    } finally {
      isBusy = false;
      client.setActiveSession('idle');
      syncUiState();
    }
  }

  async function startCalibrateTx() {
    await startCalibrateMode({
      alertEl: els.pttAlert,
      requireMycall: true,
      toneByte: getCalibrateToneByte(),
      modVal: els.selectCalMod?.value || '',
      setFlag: (val) => {
        pttModeActive = val;
      },
      onSuccess: () => {
        trackPostHog('opentnc_test_calibrate_start', { tone: els.selectCalTone?.value });
      },
    });
  }

  async function stopCalibrateTx() {
    await stopCalibrateMode({
      isActive: () => pttModeActive,
      setFlag: (val) => {
        pttModeActive = val;
      },
    });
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

  function stopCalCountdown() {
    if (calCountdownTimer) {
      clearInterval(calCountdownTimer);
      calCountdownTimer = null;
    }
    if (els.calRxCountdown) els.calRxCountdown.hidden = true;
    if (els.calTxCountdown) els.calTxCountdown.hidden = true;
  }

  function formatCountdown(seconds) {
    const mins = Math.floor(seconds / 60);
    const secs = String(seconds % 60).padStart(2, '0');
    return `${mins}:${secs}`;
  }

  function startCalCountdown(targetEl) {
    stopCalCountdown();
    calCountdownDeadline = Date.now() + 480000;
    const updateTick = () => {
      const remaining = Math.max(0, Math.ceil((calCountdownDeadline - Date.now()) / 1000));
      if (remaining <= 0) {
        stopCalCountdown();
        stopAnyActiveTestSession();
        return;
      }
      if (targetEl) {
        targetEl.textContent = formatCountdown(remaining);
      }
    };
    if (targetEl) {
      targetEl.textContent = formatCountdown(480);
      targetEl.hidden = false;
    }
    calCountdownTimer = setInterval(updateTick, 1000);
  }

  function getWizardToneConfig() {
    if (wizardTxMethod === 'bessel') {
      return { byte: 'L', label: 'Low Tone (1200 Hz)' };
    }
    if (wizardTxMethod === 'ear') {
      if (els.radioCalEarDistort?.checked) {
        return { byte: 'H', label: 'High Tone (2200 Hz)' };
      }
      return { byte: '\r', label: 'Alternating Tones (1200 / 2200 Hz)' };
    }
    return { byte: '\r', label: 'Alternating Tones (1200 / 2200 Hz)' };
  }

  function appendGuideList(container, { heading, steps, note }) {
    if (!container) return;
    const title = document.createElement('strong');
    title.textContent = heading;
    const list = document.createElement('ol');
    for (const stepText of steps) {
      const li = document.createElement('li');
      li.textContent = stepText;
      list.appendChild(li);
    }
    const nodes = [title, list];
    if (note) {
      const p = document.createElement('p');
      p.className = 'form-hint';
      p.textContent = note;
      nodes.push(p);
    }
    container.replaceChildren(...nodes);
  }

  function updateCalProfileSummary(txHw, rxHw) {
    if (!els.calProfileSummary) return;
    const isDefault = txHw === '1200' && rxHw === 'none';
    const txLabel = txHw === '9600' ? '9600-baud TX pot' : 'Pre-calibrated 50 mVpp TX';
    const rxLabel =
      rxHw === 'active' ? 'Active RX amp pot' : rxHw === 'passive' ? 'Passive RX pot' : 'No RX pot';
    const title = document.createElement('strong');
    title.textContent = isDefault ? 'NA6D OpenTNC (Standard)' : 'Custom / DIY Profile';
    const detail = document.createTextNode(` — ${txLabel} · ${rxLabel}`);
    els.calProfileSummary.replaceChildren(title, detail);
    if (els.btnCalProfileReset) {
      els.btnCalProfileReset.hidden = isDefault;
    }
  }

  function renderCalWizardGuides() {
    const rxHw = els.selectCalRxHw?.value || 'none';
    const txHw = els.selectCalTxHw?.value || '1200';

    updateCalProfileSummary(txHw, rxHw);
    appendGuideList(els.calRxGuide, RX_GUIDES[rxHw] || RX_GUIDES.none);
    appendGuideList(els.calTxBallpark, TX_BALLPARK_GUIDES[txHw] || TX_BALLPARK_GUIDES[1200]);

    if (els.calEarSubmode) {
      els.calEarSubmode.hidden = wizardTxMethod !== 'ear';
    }
    const toneCfg = getWizardToneConfig();
    if (els.inputCalWizardTone) {
      els.inputCalWizardTone.value = toneCfg.label;
    }

    const methodKey =
      wizardTxMethod === 'ear'
        ? els.radioCalEarDistort?.checked
          ? 'earDistort'
          : 'earLoudness'
        : wizardTxMethod === 'meter'
          ? 'meter'
          : 'bessel';
    appendGuideList(els.calTxGuide, TX_METHOD_GUIDES[methodKey]);
  }

  async function enterCalibrateIdle() {
    await startCalibrateMode({
      alertEl: els.calAlert,
      requireMycall: false,
      countdownEl: els.calRxCountdown,
      setFlag: (val) => {
        calRxMonitorActive = val;
      },
      onSuccess: () => {
        trackPostHog('opentnc_cal_wizard_rx_start', { rx_hw: els.selectCalRxHw?.value });
      },
    });
  }

  async function stopCalRxMonitor() {
    await stopCalibrateMode({
      isActive: () => calRxMonitorActive,
      setFlag: (val) => {
        calRxMonitorActive = val;
      },
      stopCountdownFlag: true,
    });
  }

  async function toggleCalRxMonitor() {
    if (calRxMonitorActive) {
      await stopCalRxMonitor();
    } else {
      await enterCalibrateIdle();
    }
  }

  async function startCalTxWizard() {
    const toneCfg = getWizardToneConfig();
    await startCalibrateMode({
      alertEl: els.calAlert,
      requireMycall: true,
      toneByte: toneCfg.byte,
      modVal: els.selectCalWizardMod?.value || '',
      countdownEl: els.calTxCountdown,
      setFlag: (val) => {
        calTxWizardActive = val;
      },
      onSuccess: () => {
        trackPostHog('opentnc_cal_wizard_tx_start', {
          method: wizardTxMethod,
          tone: toneCfg.label,
        });
      },
    });
  }

  async function stopCalTxWizard() {
    await stopCalibrateMode({
      isActive: () => calTxWizardActive,
      setFlag: (val) => {
        calTxWizardActive = val;
      },
      stopCountdownFlag: true,
    });
  }

  async function toggleCalTxWizard() {
    if (calTxWizardActive) {
      await stopCalTxWizard();
    } else {
      await startCalTxWizard();
    }
  }

  async function setWizardStep(nextStep, focusHeading = false) {
    if (isTransitioningStep || isBusy) return;
    let clamped = Math.max(1, Math.min(4, Number(nextStep) || 1));
    if (!client.isConnected && clamped > 1) {
      clamped = 1;
    }
    isTransitioningStep = true;
    syncUiState();
    try {
      if (clamped !== wizardStep) {
        await stopAnyActiveTestSession();
        showAlert(els.calAlert, null, '');
      }
      wizardStep = clamped;
      document.querySelectorAll('.cal-step-pill').forEach((pill) => {
        const stepNum = Number(pill.dataset.calStep);
        const isActive = stepNum === wizardStep;
        pill.classList.toggle('active', isActive);
        pill.classList.toggle('completed', stepNum < wizardStep);
        if (isActive) {
          pill.setAttribute('aria-current', 'step');
        } else {
          pill.removeAttribute('aria-current');
        }
      });
      let activePane = null;
      for (let i = 1; i <= 4; i += 1) {
        const pane = document.getElementById(`opentnc-cal-step-${i}`);
        if (pane) {
          pane.hidden = i !== wizardStep;
          if (i === wizardStep) activePane = pane;
        }
      }
      renderCalWizardGuides();
      if (focusHeading && activePane) {
        activePane.querySelector('h3')?.focus();
      }
    } finally {
      isTransitioningStep = false;
      syncUiState();
    }
  }

  async function stopAnyActiveTestSession() {
    if (stopSessionPromise) return stopSessionPromise;
    stopSessionPromise = (async () => {
      if (pttModeActive) {
        await stopCalibrateTx();
      }
      if (calRxMonitorActive) {
        await stopCalRxMonitor();
      }
      if (calTxWizardActive) {
        await stopCalTxWizard();
      }
      if (testPacketsActive) {
        await stopStreamingTestCommand('testpackets');
      }
      if (testWaveformActive) {
        await stopStreamingTestCommand('testwaveform');
      }
      if (converseActive) {
        await exitConverseMode();
      }
    })();
    try {
      await stopSessionPromise;
    } finally {
      stopSessionPromise = null;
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
      calRxMonitorActive ||
      calTxWizardActive ||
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

  function normalizeCallsign(raw, label = 'Callsign') {
    const cleaned = String(raw || '')
      .trim()
      .toUpperCase();
    if (!cleaned) {
      throw new Error(`${label} is required.`);
    }
    if (!/^[A-Z0-9]{1,6}(?:-(?:[0-9]|1[0-5]))?$/.test(cleaned)) {
      throw new Error(
        `Invalid ${label.toLowerCase()} "${cleaned}". Use up to 6 alphanumeric characters with optional -0 to -15 SSID.`
      );
    }
    return cleaned;
  }

  function parseViaList(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return [];
    const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
    if (tokens.length > 8) {
      throw new Error('At most 8 Via digipeaters are allowed.');
    }
    return tokens.map((tok) => normalizeCallsign(tok, 'Via digipeater'));
  }

  function parseOptionalIntInRange(raw, label, min, max) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return null;
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`${label} must be an integer between ${min} and ${max}.`);
    }
    const num = Number(trimmed);
    if (num < min || num > max) {
      throw new Error(`${label} must be between ${min} and ${max}.`);
    }
    return num;
  }

  function buildConnectCommand({ target, viaRaw, v22, maxframe, paclen, retries, frack }) {
    const dest = normalizeCallsign(target, 'Target callsign');
    const viaList = parseViaList(viaRaw);
    const parts = ['connect', dest];
    for (const digi of viaList) {
      parts.push('Via', digi);
    }
    if (v22) {
      parts.push('V2.2');
    }
    const maxf = parseOptionalIntInRange(maxframe, 'Maxframe', 1, 8);
    if (maxf !== null) parts.push('Maxframe', String(maxf));
    const plen = parseOptionalIntInRange(paclen, 'Paclen', 1, 256);
    if (plen !== null) parts.push('Paclen', String(plen));
    const ret = parseOptionalIntInRange(retries, 'Retries', 1, 32);
    if (ret !== null) parts.push('Retries', String(ret));
    const frk = parseOptionalIntInRange(frack, 'Frack', 1, 60);
    if (frk !== null) parts.push('Frack', String(frk));
    return parts.join(' ');
  }

  function buildUnprotoCommand({ dest, viaRaw }) {
    const target = normalizeCallsign(dest, 'To callsign');
    const viaList = parseViaList(viaRaw);
    if (viaList.length === 0) {
      return `unproto ${target}`;
    }
    return `unproto ${target} VIA ${viaList.join(' ')}`;
  }

  window.openTncLinkHelpers = {
    normalizeCallsign,
    parseViaList,
    buildConnectCommand,
    buildUnprotoCommand,
  };

  async function withExpertMode(fn) {
    const modeOut = await client.sendCommand('mode', { timeoutMs: 2000 });
    const modeMatch = modeOut.match(/MODE\s+(Normal|Expert)/i);
    const priorMode = modeMatch ? modeMatch[1] : null;
    if (priorMode && priorMode.toLowerCase() !== 'expert') {
      await client.sendCommand('mode expert', { timeoutMs: 2000 });
    }
    try {
      return await fn();
    } finally {
      if (priorMode && priorMode.toLowerCase() !== 'expert' && client.isConnected) {
        await client
          .sendCommand(`mode ${priorMode.toLowerCase()}`, { timeoutMs: 2000 })
          .catch(() => {});
      }
    }
  }

  async function connectLink() {
    if (!client.isConnected || isBusy || client.activeSession !== 'idle') return;
    showAlert(els.linkAlert, null, '');
    if (!requireMycallAlert(els.linkAlert)) return;

    let cmd;
    try {
      cmd = buildConnectCommand({
        target: els.inputConnTarget?.value,
        viaRaw: els.inputConnVia?.value,
        v22: Boolean(els.checkConnV22?.checked),
        maxframe: els.inputConnMaxframe?.value,
        paclen: els.inputConnPaclen?.value,
        retries: els.inputConnRetries?.value,
        frack: els.inputConnFrack?.value,
      });
    } catch (err) {
      showAlert(els.linkAlert, 'warning', err.message || String(err));
      return;
    }

    try {
      isBusy = true;
      syncUiState();
      const out = await client.sendCommand(cmd, { timeoutMs: 3000 });
      if (
        /Improper callsign|Too many digipeaters|Can't establish|MYCALL has not been set/i.test(out)
      ) {
        showAlert(els.linkAlert, 'warning', out.trim());
      } else {
        trackPostHog('opentnc_test_link_connect', { v22: Boolean(els.checkConnV22?.checked) });
      }
    } catch (err) {
      showAlert(els.linkAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function disconnectLink() {
    if (!client.isConnected || isBusy) return;
    showAlert(els.linkAlert, null, '');
    try {
      isBusy = true;
      syncUiState();
      if (converseActive) {
        await client.enterCommandMode();
        converseActive = false;
        client.setActiveSession('idle');
      }
      const out = await client.sendCommand('disconnect', { timeoutMs: 2500 });
      linkConnected = false;
      if (/No connection/i.test(out)) {
        showAlert(els.linkAlert, 'info', 'No active connection to disconnect.');
      }
      trackPostHog('opentnc_test_link_disconnect');
    } catch (err) {
      showAlert(els.linkAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function setEchoCall(overrideCall = null) {
    if (!client.isConnected || isBusy || client.activeSession !== 'idle') return;
    showAlert(els.linkAlert, null, '');

    let call;
    try {
      call = normalizeCallsign(overrideCall ?? els.inputEchoCall?.value, 'Echo callsign');
    } catch (err) {
      showAlert(els.linkAlert, 'warning', err.message || String(err));
      return;
    }

    try {
      isBusy = true;
      syncUiState();
      const out = await withExpertMode(() =>
        client.sendCommand(`echocall ${call}`, { timeoutMs: 2500 })
      );
      if (/Incorrect callsign/i.test(out)) {
        showAlert(els.linkAlert, 'warning', out.trim());
      } else {
        if (els.inputEchoCall) {
          els.inputEchoCall.value = call === 'NOCALL' ? '' : call;
        }
        showAlert(
          els.linkAlert,
          'success',
          call === 'NOCALL' ? 'Local RF echo disabled (NOCALL).' : `Echo callsign set to ${call}.`
        );
        trackPostHog('opentnc_test_echocall', { enabled: call !== 'NOCALL' });
      }
    } catch (err) {
      showAlert(els.linkAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function exitConverseMode() {
    if (!converseActive) return;
    converseActive = false;
    try {
      if (client.isConnected) {
        await client.enterCommandMode();
      }
    } catch {
      // Ignore disconnect errors
    } finally {
      client.setActiveSession('idle');
      syncUiState();
    }
  }

  async function toggleConverseMode() {
    if (!client.isConnected || isBusy) return;
    showAlert(els.linkAlert, null, '');

    if (converseActive) {
      isBusy = true;
      syncUiState();
      await exitConverseMode();
      isBusy = false;
      syncUiState();
      return;
    }

    if (client.activeSession !== 'idle') return;
    if (!requireMycallAlert(els.linkAlert)) return;

    try {
      isBusy = true;
      syncUiState();
      if (!linkConnected && els.inputUnprotoTo?.value.trim()) {
        const unprotoCmd = buildUnprotoCommand({
          dest: els.inputUnprotoTo.value,
          viaRaw: els.inputUnprotoVia?.value,
        });
        await client.sendCommand(unprotoCmd, { timeoutMs: 2500 });
      }

      client.monitor.clearBuffer();
      await client.writeText('converse\r');
      const res = await client.monitor.waitFor('Entering converse mode', 1500);
      if (!res.matched && /MYCALL has not been set|Can't establish/i.test(res.output)) {
        throw new Error(res.output.trim());
      }
      converseActive = true;
      client.setActiveSession('converse');
      els.inputSerialCmd?.focus();
      trackPostHog('opentnc_test_converse_enter');
    } catch (err) {
      converseActive = false;
      client.setActiveSession('idle');
      showAlert(els.linkAlert, 'error', err.message || String(err));
    } finally {
      isBusy = false;
      syncUiState();
    }
  }

  async function sendUnprotoFrame() {
    if (!client.isConnected || isBusy || client.activeSession !== 'idle') return;
    showAlert(els.linkAlert, null, '');
    if (!requireMycallAlert(els.linkAlert)) return;

    const message = els.inputUnprotoMsg?.value ?? '';
    if (!message.trim()) {
      showAlert(els.linkAlert, 'warning', 'Enter a message to transmit.');
      return;
    }

    let unprotoCmd;
    try {
      unprotoCmd = buildUnprotoCommand({
        dest: els.inputUnprotoTo?.value || 'TEST',
        viaRaw: els.inputUnprotoVia?.value,
      });
    } catch (err) {
      showAlert(els.linkAlert, 'warning', err.message || String(err));
      return;
    }

    try {
      isBusy = true;
      syncUiState();
      const unprotoOut = await client.sendCommand(unprotoCmd, { timeoutMs: 2500 });
      if (/Incorrect callsign|Only \d+ digipeaters/i.test(unprotoOut)) {
        throw new Error(unprotoOut.trim());
      }

      client.monitor.clearBuffer();
      await client.writeText('converse\r');
      const enterRes = await client.monitor.waitFor('Entering converse mode', 1500);
      if (!enterRes.matched && /MYCALL has not been set|Can't establish/i.test(enterRes.output)) {
        throw new Error(enterRes.output.trim());
      }

      await client.writeText(`${message}\r`);
      await new Promise((r) => setTimeout(r, 150));
      await client.writeBytes([0x03]);
      await client.monitor.waitFor('cmd:', 1500);

      if (els.inputUnprotoMsg) els.inputUnprotoMsg.value = '';
      showAlert(els.linkAlert, 'success', 'UNPROTO frame queued for transmission.');
      trackPostHog('opentnc_test_unproto_send');
    } catch (err) {
      if (client.isConnected) {
        await client.writeBytes([0x03]).catch(() => {});
        await client.monitor.waitFor('cmd:', 1000).catch(() => {});
      }
      showAlert(els.linkAlert, 'error', err.message || String(err));
    } finally {
      converseActive = false;
      client.setActiveSession('idle');
      isBusy = false;
      syncUiState();
    }
  }

  function isTestTabActive() {
    return els.testPanel?.classList.contains('active');
  }

  function isCalibrateTabActive() {
    return els.calibratePanel?.classList.contains('active');
  }

  document.addEventListener('DOMContentLoaded', () => {
    els.testPanel = document.getElementById('opentnc-test-panel');
    els.calibratePanel = document.getElementById('opentnc-calibrate-panel');
    els.warningBanner = document.getElementById('opentnc-test-unsupported-warning');
    els.calWarningBanner = document.getElementById('opentnc-cal-unsupported-warning');

    els.calStatus = document.getElementById('opentnc-cal-status');
    els.calAlert = document.getElementById('opentnc-cal-alert');
    els.btnCalConnect = document.getElementById('btn-opentnc-cal-connect');
    els.calDeviceInfo = document.getElementById('opentnc-cal-device-info');
    els.selectCalTxHw = document.getElementById('select-opentnc-cal-tx-hw');
    els.selectCalRxHw = document.getElementById('select-opentnc-cal-rx-hw');
    els.calProfileSummary = document.getElementById('opentnc-cal-profile-summary');
    els.btnCalProfileReset = document.getElementById('btn-opentnc-cal-profile-reset');
    els.calCustomHwDetails = document.getElementById('opentnc-cal-custom-hw');
    els.calRxGuide = document.getElementById('opentnc-cal-rx-guide');
    els.btnCalRxToggle = document.getElementById('btn-opentnc-cal-rx-toggle');
    els.indicatorCalRxDot = document.getElementById('indicator-opentnc-cal-rx-dot');
    els.calRxStateLabel = document.getElementById('opentnc-cal-rx-state-label');
    els.calRxCountdown = document.getElementById('opentnc-cal-rx-countdown');
    els.calTxBallpark = document.getElementById('opentnc-cal-tx-ballpark');
    els.calEarSubmode = document.getElementById('opentnc-cal-ear-submode');
    els.calTxGuide = document.getElementById('opentnc-cal-tx-guide');
    els.selectCalWizardMod = document.getElementById('select-opentnc-cal-wizard-mod');
    els.inputCalWizardTone = document.getElementById('input-opentnc-cal-wizard-tone');
    els.radioCalEarDistort = document.getElementById('radio-opentnc-cal-ear-distort');
    els.btnCalTxToggle = document.getElementById('btn-opentnc-cal-tx-toggle');
    els.indicatorCalTxDot = document.getElementById('indicator-opentnc-cal-tx-dot');
    els.calTxStateLabel = document.getElementById('opentnc-cal-tx-state-label');
    els.calTxCountdown = document.getElementById('opentnc-cal-tx-countdown');
    els.calStep1ConnectHint = document.getElementById('opentnc-cal-step1-connect-hint');
    els.btnCalStep1Next = document.getElementById('btn-opentnc-cal-step1-next');
    els.btnCalStep2Back = document.getElementById('btn-opentnc-cal-step2-back');
    els.btnCalStep2Next = document.getElementById('btn-opentnc-cal-step2-next');
    els.btnCalStep3Back = document.getElementById('btn-opentnc-cal-step3-back');
    els.btnCalStep3Next = document.getElementById('btn-opentnc-cal-step3-next');
    els.btnCalRestart = document.getElementById('btn-opentnc-cal-restart');

    try {
      const savedTxHw = localStorage.getItem('opentnc_cal_tx_hw');
      if (savedTxHw && els.selectCalTxHw) els.selectCalTxHw.value = savedTxHw;
      const savedRxHw = localStorage.getItem('opentnc_cal_rx_hw');
      if (savedRxHw && els.selectCalRxHw) els.selectCalRxHw.value = savedRxHw;
    } catch {
      // Ignore storage errors
    }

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

    els.linkStatus = document.getElementById('opentnc-link-status');
    els.linkQuickTestDetails = document.getElementById('opentnc-link-quicktest-details');
    els.linkAlert = document.getElementById('opentnc-link-alert');
    els.inputConnTarget = document.getElementById('input-opentnc-conn-target');
    els.inputConnVia = document.getElementById('input-opentnc-conn-via');
    els.checkConnV22 = document.getElementById('check-opentnc-conn-v22');
    els.inputConnMaxframe = document.getElementById('input-opentnc-conn-maxframe');
    els.inputConnPaclen = document.getElementById('input-opentnc-conn-paclen');
    els.inputConnRetries = document.getElementById('input-opentnc-conn-retries');
    els.inputConnFrack = document.getElementById('input-opentnc-conn-frack');
    els.btnConnConnect = document.getElementById('btn-opentnc-conn-connect');
    els.btnConnDisconnect = document.getElementById('btn-opentnc-conn-disconnect');
    els.inputEchoCall = document.getElementById('input-opentnc-echo-call');
    els.btnEchoSet = document.getElementById('btn-opentnc-echo-set');
    els.btnEchoClear = document.getElementById('btn-opentnc-echo-clear');
    els.inputUnprotoTo = document.getElementById('input-opentnc-unproto-to');
    els.inputUnprotoVia = document.getElementById('input-opentnc-unproto-via');
    els.inputUnprotoMsg = document.getElementById('input-opentnc-unproto-msg');
    els.btnUnprotoSend = document.getElementById('btn-opentnc-unproto-send');
    els.btnConverseToggle = document.getElementById('btn-opentnc-converse-toggle');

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
    if (els.calWarningBanner && !('serial' in navigator)) {
      els.calWarningBanner.hidden = false;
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
      if (/\*\*\*\s*CONNECTED/i.test(chunk)) {
        linkConnected = true;
        syncUiState();
      } else if (/\*\*\*\s*DISCONNECTED/i.test(chunk)) {
        linkConnected = false;
        converseActive = false;
        if (client.activeSession === 'converse') {
          client.setActiveSession('idle');
        }
        syncUiState();
      }
      if (/Entering converse mode/i.test(chunk)) {
        converseActive = true;
        syncUiState();
      } else if (/Exited converse mode/i.test(chunk)) {
        converseActive = false;
        if (client.activeSession === 'converse') {
          client.setActiveSession('idle');
        }
        syncUiState();
      }
      if (
        !isBusy &&
        (testPacketsActive ||
          testWaveformActive ||
          pttModeActive ||
          calRxMonitorActive ||
          calTxWizardActive ||
          converseActive) &&
        /(?:^|\n)cmd:\s*$/.test(terminalBuffer)
      ) {
        testPacketsActive = false;
        testWaveformActive = false;
        pttModeActive = false;
        calRxMonitorActive = false;
        calTxWizardActive = false;
        converseActive = false;
        stopCalCountdown();
        priorModeBeforeTest = null;
        client.setActiveSession('idle');
        syncUiState();
      }
    });

    // React to shared serial connection changes (e.g. from Configure OpenTNC tab)
    client.onConnectionChange((connected) => {
      if (!connected) {
        const wasPastStep1 = wizardStep > 1;
        pttModeActive = false;
        calRxMonitorActive = false;
        calTxWizardActive = false;
        stopCalCountdown();
        testPacketsActive = false;
        testWaveformActive = false;
        lampTestActive = false;
        linkConnected = false;
        converseActive = false;
        g3ruhSupported = false;
        currentMycall = '';
        priorModeBeforeTest = null;
        pttPressActive = false;
        spacebarHeld = false;
        renderStatsBox(null);
        appendTerminal('\n--- Serial Terminal Disconnected ---\n');
        if (wasPastStep1) {
          setWizardStep(1, false).then(() => {
            if (isCalibrateTabActive()) {
              showAlert(
                els.calAlert,
                'warning',
                'OpenTNC disconnected. Reconnect in Step 1 to continue calibration.'
              );
            }
          });
        }
      } else {
        clearTerminal();
        if (isTestTabActive() || isCalibrateTabActive()) {
          inspectDeviceForTest();
        }
      }
      syncUiState();
    });

    async function refreshTestOrCalView() {
      await stopAnyActiveTestSession();
      if (client.isConnected && client.activeSession === 'idle') {
        await inspectDeviceForTest();
      }
      syncUiState();
    }
    window.refreshOpenTncTestView = refreshTestOrCalView;

    // When switching to Test Interface or Calibrate while already connected, refresh device info
    document.getElementById('tab-opentnc-test')?.addEventListener('click', refreshTestOrCalView);
    document
      .getElementById('tab-opentnc-calibrate')
      ?.addEventListener('click', refreshTestOrCalView);

    els.btnConnect?.addEventListener('click', () => connectTestInterface());
    els.btnCalConnect?.addEventListener('click', () =>
      connectTestInterface(els.calAlert, els.calStatus)
    );

    // Guided Calibration Wizard controls
    document.querySelectorAll('.cal-step-pill').forEach((pill) => {
      pill.addEventListener('click', () => setWizardStep(pill.dataset.calStep, false));
    });
    els.btnCalStep1Next?.addEventListener('click', () => setWizardStep(2, true));
    els.btnCalStep2Back?.addEventListener('click', () => setWizardStep(1, true));
    els.btnCalStep2Next?.addEventListener('click', () => setWizardStep(3, true));
    els.btnCalStep3Back?.addEventListener('click', () => setWizardStep(2, true));
    els.btnCalStep3Next?.addEventListener('click', () => setWizardStep(4, true));
    els.btnCalRestart?.addEventListener('click', () => setWizardStep(1, true));

    els.selectCalTxHw?.addEventListener('change', () => {
      try {
        localStorage.setItem('opentnc_cal_tx_hw', els.selectCalTxHw.value);
      } catch {
        // Ignore storage errors
      }
      renderCalWizardGuides();
    });
    els.selectCalRxHw?.addEventListener('change', () => {
      try {
        localStorage.setItem('opentnc_cal_rx_hw', els.selectCalRxHw.value);
      } catch {
        // Ignore storage errors
      }
      renderCalWizardGuides();
    });
    els.btnCalProfileReset?.addEventListener('click', () => {
      if (els.selectCalTxHw) els.selectCalTxHw.value = '1200';
      if (els.selectCalRxHw) els.selectCalRxHw.value = 'none';
      if (els.calCustomHwDetails) els.calCustomHwDetails.open = false;
      try {
        localStorage.removeItem('opentnc_cal_tx_hw');
        localStorage.removeItem('opentnc_cal_rx_hw');
      } catch {
        // Ignore storage errors
      }
      renderCalWizardGuides();
    });
    document.querySelectorAll('.cal-method-card').forEach((card) => {
      card.addEventListener('click', async () => {
        if (isBusy) return;
        if (calTxWizardActive) {
          await stopCalTxWizard();
        }
        wizardTxMethod = card.dataset.calMethod || 'bessel';
        document.querySelectorAll('.cal-method-card').forEach((c) => {
          const active = c === card;
          c.classList.toggle('active', active);
          c.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        renderCalWizardGuides();
      });
    });
    document.querySelectorAll('input[name="opentnc-cal-ear-mode"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        renderCalWizardGuides();
        if (calTxWizardActive && client.isConnected) {
          client.writeText(getWizardToneConfig().byte).catch(() => {});
        }
      });
    });
    els.selectCalWizardMod?.addEventListener('change', () => {
      const val = els.selectCalWizardMod.value;
      if (calTxWizardActive && client.isConnected && (val === '0' || val === '1')) {
        client.writeText(val).catch(() => {});
      }
    });
    els.btnCalRxToggle?.addEventListener('click', toggleCalRxMonitor);
    els.btnCalTxToggle?.addEventListener('click', toggleCalTxWizard);

    renderCalWizardGuides();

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

    els.btnConnConnect?.addEventListener('click', connectLink);
    els.btnConnDisconnect?.addEventListener('click', disconnectLink);
    els.btnEchoSet?.addEventListener('click', () => setEchoCall());
    els.btnEchoClear?.addEventListener('click', () => setEchoCall('NOCALL'));
    els.btnUnprotoSend?.addEventListener('click', sendUnprotoFrame);
    els.btnConverseToggle?.addEventListener('click', toggleConverseMode);
    els.inputUnprotoMsg?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendUnprotoFrame();
      }
    });

    els.btnConsoleCtrlC?.addEventListener('click', () => {
      if (pttModeActive) {
        stopCalibrateTx();
      } else if (calRxMonitorActive) {
        stopCalRxMonitor();
      } else if (calTxWizardActive) {
        stopCalTxWizard();
      } else if (testPacketsActive) {
        stopStreamingTestCommand('testpackets');
      } else if (testWaveformActive) {
        stopStreamingTestCommand('testwaveform');
      } else if (converseActive) {
        exitConverseMode();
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
