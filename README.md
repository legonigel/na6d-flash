# NA6D Flash

Browser-based firmware flasher, configurator, and diagnostic utility for the [AIOC](https://github.com/skuep/AIOC) and [OpenTNC](https://gitlab.com/davidplatt/opentnc), hosted at [flash.na6d.com](https://flash.na6d.com).

## Features

### AIOC

- **Flash Firmware**: WebUSB DFU firmware writing and backup for STM32-based AIOC hardware.
- **Configure AIOC**: WebHID settings editor with offline editing, shareable configuration links, and dirty-state confirmations.
- **Test Utility**: PTT control, audio calibration tones, Morse ID, and serial loopback testing.

### OpenTNC

- **Flash OpenTNC**:
  - Supports RP2040 / RP2350 boards (UF2 via File System Access API direct drive write or `.uf2` download fallback) and STM32 BlackPill (WebUSB DFU).
  - **Check Installed Version**: Queries the `VERSION` command over Web Serial (supported on OpenTNC v8.4+) and compares it against the selected release before flashing.
  - One-click **Reboot OpenTNC into Update Mode (USB Serial)** (`mode expert` + `plugh!`).
- **Configure OpenTNC**:
  - Web Serial `cmd:` configurator with automatic KISS/Converse/Transparent mode escape.
  - Quick Presets, offline editing, shareable configuration links, dirty-state confirmations, temporary RAM apply, and **Save to Flash (Stay in `cmd:`)**.
  - Displays detected firmware version (`VERSION` on v8.4+), callsign, startup KISS mode, and hardware capabilities.
- **Test & Console**:
  - TX Audio & PTT calibration (1200 / 2200 Hz tones, test packets, G3RUH waveform).
  - LED lamp test, RX monitor, packet/FX.25 statistics, and an interactive `cmd:` serial console.

## Development

```bash
npm install
npm run dev      # Local Wrangler dev server
npm run build    # Build and minify assets into dist/
npm run lint     # Run ESLint, Stylelint, and HTMLHint
npm run format:check
```

## Open Source Attributions and Licenses

This repository integrates code from the following third-party projects:

- **[webdfu](https://github.com/devanlai/webdfu)** by Devan Lai: A WebUSB-based Device Firmware Upgrade (DFU) protocol implementation. Used for browser-based firmware uploading (`src/dfu.js`, `src/dfuse.js`). Licensed under the [ISC License](https://spdx.org/licenses/ISC.html) (included in the headers of the respective files).
- **[FileSaver.js](https://github.com/eligrey/FileSaver.js)** by Eli Grey: A client-side file-saving library. Used for downloading firmware backups (`src/FileSaver.js`). Licensed under the [MIT License](https://github.com/eligrey/FileSaver.js/blob/master/LICENSE.md) (included in the header of the file).
