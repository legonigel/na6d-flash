// Shared Web Serial transport and command-mode client for OpenTNC
/* exported OPENTNC_USB_FILTERS, OpenTncSerialClient, getSharedOpenTncClient */

const OPENTNC_USB_FILTERS = [{ usbVendorId: 0x1209, usbProductId: 0xae6e }];

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createOpenTncMonitor(reader, onChunk = null) {
  const decoder = new TextDecoder();
  let rxBuffer = '';
  let notifyWaiter = null;
  let chunkHandler = onChunk;
  let closed = false;

  const loopPromise = (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          const text = decoder.decode(value, { stream: true });
          rxBuffer += text;
          if (rxBuffer.length > 32768) {
            rxBuffer = rxBuffer.slice(-8192);
          }
          if (typeof chunkHandler === 'function' && text) {
            chunkHandler(text);
          }
          if (notifyWaiter) notifyWaiter();
        }
      }
    } catch {
      // Expected when reader is cancelled or port disconnects
    }
  })();

  return {
    setOnChunk(cb) {
      chunkHandler = cb;
    },
    async waitFor(pattern, timeoutMs) {
      const existingIdx = rxBuffer.indexOf(pattern);
      if (existingIdx !== -1) {
        const captured = rxBuffer.slice(0, existingIdx);
        rxBuffer = rxBuffer.slice(existingIdx + pattern.length);
        return { matched: true, output: captured };
      }

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          notifyWaiter = null;
          resolve({ matched: false, output: rxBuffer });
        }, timeoutMs);

        notifyWaiter = () => {
          const idx = rxBuffer.indexOf(pattern);
          if (idx !== -1) {
            clearTimeout(timer);
            notifyWaiter = null;
            const captured = rxBuffer.slice(0, idx);
            rxBuffer = rxBuffer.slice(idx + pattern.length);
            resolve({ matched: true, output: captured });
          }
        };
      });
    },
    clearBuffer() {
      rxBuffer = '';
    },
    hasPattern(pattern) {
      return rxBuffer.includes(pattern);
    },
    async stop() {
      closed = true;
      notifyWaiter = null;
      try {
        await reader.cancel();
      } catch {
        // Ignore
      }
      await loopPromise;
    },
  };
}

class OpenTncSerialClient {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.monitor = null;
    this.queue = Promise.resolve();
    this.encoder = new TextEncoder();
    this.onDisconnectCallback = null;
    this.dataListeners = new Set();
    this.connectionListeners = new Set();
    this.activeSession = 'idle';
    this.deviceVersionInfo = null;
    this.versionChecked = false;
    this._handlePortDisconnect = this._handlePortDisconnect.bind(this);
  }

  static parseVersionOutput(output) {
    if (!output || /Unknown command:/i.test(output)) {
      return null;
    }
    const versionMatch = output.match(
      /\bOpenTNC\s+([^\s,]+)(?:,\s*built from git version\s+(\S+))?/i
    );
    if (!versionMatch) {
      return null;
    }
    const zephyrMatch = output.match(/Running on Zephyr OS,\s*version\s+(\S+)/i);
    return {
      version: versionMatch[1],
      gitVersion: versionMatch[2] || null,
      zephyrVersion: zephyrMatch ? zephyrMatch[1] : null,
      raw: output.trim(),
    };
  }

  static formatVersion(info) {
    if (!info || !info.version) return null;
    const versionLabel = /^v/i.test(info.version) ? info.version : `v${info.version}`;
    return info.gitVersion ? `${versionLabel} (${info.gitVersion})` : versionLabel;
  }

  get isConnected() {
    return Boolean(this.port && this.writer && this.monitor);
  }

  onData(listener) {
    if (typeof listener === 'function') {
      this.dataListeners.add(listener);
    }
    return () => this.dataListeners.delete(listener);
  }

  onConnectionChange(listener) {
    if (typeof listener === 'function') {
      this.connectionListeners.add(listener);
    }
    return () => this.connectionListeners.delete(listener);
  }

  _notifyConnectionChange(connected) {
    for (const listener of this.connectionListeners) {
      try {
        listener(connected);
      } catch {
        // Ignore listener errors
      }
    }
  }

  setActiveSession(session) {
    this.activeSession = session || 'idle';
  }

  _handlePortDisconnect(event) {
    if (this.port && event.target === this.port) {
      const cb = this.onDisconnectCallback;
      this.cleanupLocalState();
      this._notifyConnectionChange(false);
      if (typeof cb === 'function') {
        cb();
      }
    }
  }

  async connect(existingPort = null) {
    if (!('serial' in navigator)) {
      throw new Error('Web Serial is not supported in this browser.');
    }
    if (this.isConnected) {
      await this.disconnect();
    }

    const port =
      existingPort || (await navigator.serial.requestPort({ filters: OPENTNC_USB_FILTERS }));
    await port.open({ baudRate: 115200 });

    if (!port.readable || !port.writable) {
      await port.close().catch(() => {});
      throw new Error('Serial port streams are unavailable.');
    }

    this.port = port;
    this.writer = port.writable.getWriter();
    this.reader = port.readable.getReader();
    this.monitor = createOpenTncMonitor(this.reader, (text) => {
      for (const listener of this.dataListeners) {
        try {
          listener(text);
        } catch {
          // Ignore listener errors
        }
      }
    });
    this.activeSession = 'idle';

    navigator.serial.addEventListener('disconnect', this._handlePortDisconnect);
    this._notifyConnectionChange(true);
    return port;
  }

  async writeBytes(bytes) {
    if (!this.writer) throw new Error('Serial port is not connected.');
    await this.writer.write(new Uint8Array(bytes));
  }

  async writeText(text) {
    if (!this.writer) throw new Error('Serial port is not connected.');
    await this.writer.write(this.encoder.encode(text));
  }

  async enterCommandMode(onStatus = null) {
    if (!this.isConnected) throw new Error('Serial port is not connected.');

    // 1. Exit KISS mode (\xC0\xFF\xC0) and Converse mode (\x03)
    await this.writeBytes([0xc0, 0xff, 0xc0]);
    await sleepMs(80);
    await this.writeBytes([0x03]);
    await sleepMs(80);

    // 2. Clear partial line (\x18), let any echo settle, and sync on a fresh cmd:
    await this.writeBytes([0x18]);
    await sleepMs(150);
    this.monitor.clearBuffer();
    await this.writeText('\r');
    let res = await this.monitor.waitFor('cmd:', 1500);

    // 3. Timed escape from Transparent mode if no prompt yet
    if (!res.matched) {
      if (typeof onStatus === 'function') {
        onStatus('Waiting for OpenTNC command prompt...');
      }
      await sleepMs(1150);
      await this.writeBytes([0x03, 0x03, 0x03]);
      await sleepMs(1150);
      await this.writeBytes([0x18]);
      await sleepMs(150);
      this.monitor.clearBuffer();
      await this.writeText('\r');
      res = await this.monitor.waitFor('cmd:', 2500);
    }

    if (!res.matched) {
      throw new Error(
        'OpenTNC did not respond with a command prompt. Verify it is powered on and connected.'
      );
    }
    return res.output;
  }

  sendCommand(cmd, { waitFor = 'cmd:', timeoutMs = 2500 } = {}) {
    const run = async () => {
      if (!this.isConnected) throw new Error('Serial port is not connected.');
      this.monitor.clearBuffer();
      await this.writeText(`${cmd}\r`);
      const res = await this.monitor.waitFor(waitFor, timeoutMs);
      if (!res.matched) {
        throw new Error(`Timed out waiting for response to "${cmd}".`);
      }
      return res.output.replace(/\r/g, '');
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  loadFile(path, content, { onProgress = null } = {}) {
    const run = async () => {
      if (!this.isConnected) throw new Error('Serial port is not connected.');
      this.monitor.clearBuffer();
      await this.writeText(`LOAD ${path}\r`);
      const readyRes = await this.monitor.waitFor('End the transfer by sending control-D.', 2500);
      if (!readyRes.matched) {
        const errLine = readyRes.output.replace(/\r/g, '').trim();
        throw new Error(errLine || `OpenTNC did not enter LOAD mode for "${path}".`);
      }

      this.monitor.clearBuffer();
      const bytes = this.encoder.encode(content);
      const chunkSize = 64;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.slice(offset, offset + chunkSize);
        await this.writeBytes(slice);
        if (typeof onProgress === 'function') {
          onProgress(Math.min(offset + slice.length, bytes.length), bytes.length);
        }
        await sleepMs(12);
        if (this.monitor.hasPattern('cmd:')) {
          throw new Error(
            `OpenTNC aborted file transfer for "${path}" early (possibly out of flash space).`
          );
        }
      }

      this.monitor.clearBuffer();
      await this.writeBytes([0x04]);
      const doneRes = await this.monitor.waitFor('cmd:', 5000);
      if (!doneRes.matched) {
        throw new Error(`Timed out waiting for OpenTNC to finish writing "${path}".`);
      }
      const out = doneRes.output.replace(/\r/g, '').trim();
      if (/Can't (write|open)|already exists|no space|error/i.test(out)) {
        throw new Error(out);
      }
      return out;
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async detectVersion() {
    if (!this.isConnected) return null;
    try {
      const output = await this.sendCommand('VERSION', { timeoutMs: 2000 });
      this.deviceVersionInfo = OpenTncSerialClient.parseVersionOutput(output);
    } catch {
      this.deviceVersionInfo = null;
    } finally {
      this.versionChecked = true;
    }
    return this.deviceVersionInfo;
  }

  cleanupLocalState() {
    navigator.serial?.removeEventListener('disconnect', this._handlePortDisconnect);
    this.monitor = null;
    this.reader = null;
    this.writer = null;
    this.port = null;
    this.activeSession = 'idle';
    this.deviceVersionInfo = null;
    this.versionChecked = false;
  }

  async disconnect() {
    navigator.serial?.removeEventListener('disconnect', this._handlePortDisconnect);
    if (this.activeSession !== 'idle' && this.writer) {
      try {
        await this.writer.write(new Uint8Array([0x03]));
        await sleepMs(50);
      } catch {
        // Ignore write errors during teardown
      }
    }
    if (this.monitor) {
      await this.monitor.stop().catch(() => {});
    }
    try {
      if (this.reader) this.reader.releaseLock();
    } catch {
      // Ignore cleanup errors on expected USB disconnect
    }
    try {
      if (this.writer) this.writer.releaseLock();
    } catch {
      // Ignore cleanup errors
    }
    try {
      if (this.port) await this.port.close();
    } catch {
      // Ignore cleanup errors on expected USB disconnect
    }
    this.cleanupLocalState();
    this._notifyConnectionChange(false);
  }
}

let sharedOpenTncClient = null;

function getSharedOpenTncClient() {
  if (!sharedOpenTncClient) {
    sharedOpenTncClient = new OpenTncSerialClient();
  }
  return sharedOpenTncClient;
}
