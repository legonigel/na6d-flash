// Shared Web Serial transport and command-mode client for OpenTNC
/* exported OPENTNC_USB_FILTERS, OpenTncSerialClient */

const OPENTNC_USB_FILTERS = [{ usbVendorId: 0x1209, usbProductId: 0xae6e }];

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createOpenTncMonitor(reader) {
  const decoder = new TextDecoder();
  let rxBuffer = '';
  let notifyWaiter = null;
  let closed = false;

  const loopPromise = (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          rxBuffer += decoder.decode(value, { stream: true });
          if (rxBuffer.length > 32768) {
            rxBuffer = rxBuffer.slice(-8192);
          }
          if (notifyWaiter) notifyWaiter();
        }
      }
    } catch {
      // Expected when reader is cancelled or port disconnects
    }
  })();

  return {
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
    this._handlePortDisconnect = this._handlePortDisconnect.bind(this);
  }

  get isConnected() {
    return Boolean(this.port && this.writer && this.monitor);
  }

  _handlePortDisconnect(event) {
    if (this.port && event.target === this.port) {
      const cb = this.onDisconnectCallback;
      this.cleanupLocalState();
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
    this.monitor = createOpenTncMonitor(this.reader);

    navigator.serial.addEventListener('disconnect', this._handlePortDisconnect);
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

  cleanupLocalState() {
    navigator.serial?.removeEventListener('disconnect', this._handlePortDisconnect);
    this.monitor = null;
    this.reader = null;
    this.writer = null;
    this.port = null;
  }

  async disconnect() {
    navigator.serial?.removeEventListener('disconnect', this._handlePortDisconnect);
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
  }
}
