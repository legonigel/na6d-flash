// Shared analytics and utility helpers across NA6D Web Flasher pages
/* exported trackPostHog, trackException, trackGA, copyToClipboard, escapeHtml, detectOS, initOsTabs, openOsTroubleshoot, attachCopyButtons, getOsConnectionHint, formatFirmwareSize, renderReleaseMetaHtml, buildDiagnosticReport, attachDiagnosticCopyButton, parseOpenTncMounts, validateOpenTncStoragePath */

function trackPostHog(eventName, params = {}) {
  if (typeof posthog !== 'undefined' && typeof posthog.capture === 'function') {
    posthog.capture(eventName, params);
  }
}

function trackException(err, extraParams = {}) {
  const errMsg = err?.message || String(err);
  if (
    err?.name === 'NotFoundError' &&
    (errMsg.includes('No device selected') ||
      errMsg.includes('No port selected') ||
      errMsg.includes('requestDevice') ||
      errMsg.includes('requestPort'))
  ) {
    return;
  }

  if (typeof posthog !== 'undefined' && typeof posthog.captureException === 'function') {
    let errorObj;
    if (err instanceof Error) {
      errorObj = err;
    } else if (err && typeof err === 'object' && err.stack) {
      errorObj = new Error(err.message || String(err));
      errorObj.stack = err.stack;
      if (err.name) {
        errorObj.name = err.name;
      }
    } else {
      errorObj = new Error(String(err));
    }

    const properties = {
      ...extraParams,
      error_stack: errorObj.stack || '',
    };

    posthog.captureException(errorObj, properties);
  }
}

function trackGA(eventName, params = {}) {
  if (typeof gtag === 'function') {
    gtag('event', eventName, params);
  }
}

function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text);
  }

  // Fallback method for older browsers or non-secure HTTP contexts
  return new Promise((resolve, reject) => {
    try {
      const textArea = document.createElement('textarea');
      textArea.value = text;
      textArea.style.top = '0';
      textArea.style.left = '0';
      textArea.style.position = 'fixed';
      textArea.style.opacity = '0';
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();

      const successful = document.execCommand('copy');
      document.body.removeChild(textArea);

      if (successful) {
        resolve();
      } else {
        reject(new Error('execCommand copy was unsuccessful'));
      }
    } catch (err) {
      reject(err);
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function detectOS() {
  const uadPlatform = navigator.userAgentData?.platform || '';
  const ua = navigator.userAgent || '';
  const plat = navigator.platform || '';
  const source = uadPlatform || `${plat} ${ua}`;

  if (/android/i.test(ua)) return 'other';
  if (/win/i.test(source)) return 'windows';
  if (/mac/i.test(source)) return 'macos';
  if (/cros|chrome\s?os/i.test(source)) return 'chromeos';
  if (/linux|x11/i.test(source)) return 'linux';
  return 'other';
}

function activateOsTab(container, osKey) {
  if (!container) return;
  const tabs = Array.from(container.querySelectorAll('[data-os-tab]'));
  const panels = Array.from(container.querySelectorAll('[data-os-panel]'));
  if (tabs.length === 0 || panels.length === 0) return;

  const target = tabs.some((t) => t.dataset.osTab === osKey) ? osKey : tabs[0].dataset.osTab;

  tabs.forEach((tab) => {
    const isActive = tab.dataset.osTab === target;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
    tab.setAttribute('tabindex', isActive ? '0' : '-1');
  });

  panels.forEach((panel) => {
    panel.hidden = panel.dataset.osPanel !== target;
  });
}

function initOsTabs(root = document) {
  const detected = detectOS();
  const defaultOs = detected === 'linux' || detected === 'macos' ? detected : 'windows';

  root.querySelectorAll('[data-os-tabs]').forEach((container, containerIdx) => {
    const tabs = Array.from(container.querySelectorAll('[data-os-tab]'));
    const panels = Array.from(container.querySelectorAll('[data-os-panel]'));
    const prefix = container.closest('[id]')?.id || `os-tabs-${containerIdx}`;

    tabs.forEach((tab) => {
      const osKey = tab.dataset.osTab;
      if (!tab.id) tab.id = `${prefix}-tab-${osKey}`;
      const panel = panels.find((p) => p.dataset.osPanel === osKey);
      if (panel) {
        if (!panel.id) panel.id = `${prefix}-panel-${osKey}`;
        tab.setAttribute('aria-controls', panel.id);
        panel.setAttribute('aria-labelledby', tab.id);
      }
    });

    activateOsTab(container, defaultOs);

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => {
        activateOsTab(container, tab.dataset.osTab);
      });

      tab.addEventListener('keydown', (e) => {
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = tabs.length - 1;

        if (nextIdx >= 0) {
          e.preventDefault();
          tabs[nextIdx].focus();
          activateOsTab(container, tabs[nextIdx].dataset.osTab);
        }
      });
    });
  });
}

function openOsTroubleshoot(detailsId, osKey = detectOS()) {
  const details = document.getElementById(detailsId);
  if (!details) return;
  details.open = true;
  const tabKey = osKey === 'linux' || osKey === 'macos' ? osKey : 'windows';
  const tabContainer = details.querySelector('[data-os-tabs]');
  if (tabContainer) {
    activateOsTab(tabContainer, tabKey);
  }
  details.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function attachCopyButtons(root = document) {
  if (!document._copyTextDelegated) {
    document._copyTextDelegated = true;
    document.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-copy-text]');
      if (!btn) return;
      const textToCopy = btn.dataset.copyText;
      if (!textToCopy) return;
      if (!btn.dataset.originalLabel) {
        btn.dataset.originalLabel = btn.textContent;
      }
      const originalText = btn.dataset.originalLabel;
      clearTimeout(btn._copyTimer);
      try {
        await copyToClipboard(textToCopy);
        btn.textContent = 'Copied!';
      } catch {
        btn.textContent = 'Copy failed';
      }
      btn._copyTimer = setTimeout(() => {
        btn.textContent = originalText;
      }, 1800);
    });
  }

  root.querySelectorAll('[data-copy-target]').forEach((btn) => {
    if (!btn.dataset.originalLabel) {
      btn.dataset.originalLabel = btn.textContent;
    }
    btn.addEventListener('click', async () => {
      const targetEl = document.getElementById(btn.dataset.copyTarget);
      if (!targetEl) return;
      const originalText = btn.dataset.originalLabel;
      clearTimeout(btn._copyTimer);
      try {
        await copyToClipboard(targetEl.textContent.trim());
        btn.textContent = 'Copied!';
      } catch {
        btn.textContent = 'Copy failed';
      }
      btn._copyTimer = setTimeout(() => {
        btn.textContent = originalText;
      }, 1800);
    });
  });
}

function formatFirmwareSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function renderReleaseMetaHtml(sha256, size) {
  if (!sha256 && !size) return '';
  const parts = [];
  if (size) {
    parts.push(
      `<span class="release-meta-item">Size: <strong>${formatFirmwareSize(size)}</strong></span>`
    );
  }
  if (sha256) {
    const shortHash = `${sha256.slice(0, 12)}…${sha256.slice(-8)}`;
    parts.push(
      `<span class="release-meta-item">SHA-256: <code title="${sha256}">${shortHash}</code> <button type="button" class="btn-copy-hash" data-copy-text="${sha256}" aria-label="Copy full SHA-256 checksum">Copy</button></span>`
    );
  }
  return `<div class="release-notes-meta">${parts.join('')}</div>`;
}

function buildDiagnosticReport({ title, sections = [] }) {
  const commitEl = document.querySelector('.footer-version-link');
  const siteCommit = commitEl ? commitEl.textContent.trim() : 'unknown';
  const envFields = [
    `Timestamp: ${new Date().toISOString()}`,
    `Site Commit: ${siteCommit}`,
    `OS: ${detectOS()}`,
    `WebUSB: ${typeof navigator.usb !== 'undefined'}`,
    `WebHID: ${typeof navigator.hid !== 'undefined'}`,
    `WebSerial: ${typeof navigator.serial !== 'undefined'}`,
    `User Agent: ${navigator.userAgent || 'unknown'}`,
  ];

  const lines = [`# ${title}`, '', '## Environment', ...envFields.map((f) => `- ${f}`)];

  for (const section of sections) {
    if (!section || !section.heading) continue;
    lines.push('', `## ${section.heading}`);
    if (Array.isArray(section.fields)) {
      for (const [label, value] of section.fields) {
        lines.push(`- ${label}: ${value ?? 'N/A'}`);
      }
    }
    if (typeof section.code === 'string') {
      lines.push('```text', section.code.trim() || '(none)', '```');
    }
  }

  return lines.join('\n');
}

function attachDiagnosticCopyButton(buttonEl, getReportFn, options = {}) {
  if (!buttonEl || typeof getReportFn !== 'function') return;
  const { deviceType = 'unknown', onSuccess, onError } = options;

  buttonEl.addEventListener('click', async () => {
    const originalText = buttonEl.dataset.originalLabel || buttonEl.textContent;
    buttonEl.dataset.originalLabel = originalText;
    clearTimeout(buttonEl._diagTimer);

    try {
      const report = getReportFn();
      await copyToClipboard(report);
      buttonEl.textContent = 'Copied Report! ✓';
      trackPostHog('copy_diagnostic_report', { device: deviceType });
      if (typeof onSuccess === 'function') onSuccess();
    } catch (err) {
      buttonEl.textContent = 'Copy Failed';
      trackException(err, { module: deviceType, action: 'copy_diagnostic_report' });
      if (typeof onError === 'function') onError(err);
    }

    buttonEl._diagTimer = setTimeout(() => {
      buttonEl.textContent = originalText;
    }, 2200);
  });
}

function getOsConnectionHint(kind = 'usb') {
  const os = detectOS();
  if (os === 'linux') {
    if (kind === 'serial') {
      return 'On Linux, if the port does not appear or fails to open, install udev rules (with ID_MM_DEVICE_IGNORE="1" for ModemManager), join the dialout/plugdev group, and avoid Snap/Flatpak Chromium.';
    }
    return 'On Linux, if the device does not appear or access is denied, you likely need udev rules (/etc/udev/rules.d/) and non-Snap/Flatpak Chrome or Chromium.';
  }
  if (os === 'macos') {
    return 'On macOS, no driver is needed—accept any "Allow accessory to connect" prompt, use a data-capable USB-C cable, and close apps like CHIRP or Direwolf.';
  }
  if (os === 'windows') {
    if (kind === 'dfu') {
      return 'On Windows, DFU mode may require the WinUSB driver installed via Zadig.';
    }
    return 'On Windows, check your USB data cable and close any other software using the device.';
  }
  return 'Check your USB data cable and close any other software using the device.';
}

function parseOpenTncMounts(rawText) {
  const mounts = [];
  const lines = String(rawText ?? '')
    .replace(/\r/g, '')
    .split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === 'cmd:' || /^ls$/i.test(trimmed)) continue;
    if (/^\/[^\s/][^\s]*$/.test(trimmed)) {
      const normalized = trimmed.replace(/\/+$/, '');
      if (normalized && !mounts.includes(normalized)) {
        mounts.push(normalized);
      }
    }
  }
  return mounts;
}

function validateOpenTncStoragePath(
  path,
  { mounts = ['/flash'], maxLength = null, label = 'Path', allowDirectory = false } = {}
) {
  const activeMounts = Array.isArray(mounts) && mounts.length > 0 ? mounts : ['/flash'];
  const examplePath = allowDirectory
    ? `${activeMounts[0]}/startup.cfg or ${activeMounts[0]}/startup`
    : `${activeMounts[0]}/startup.cfg`;

  if (!path || typeof path !== 'string') {
    return `${label} must be inside a mounted filesystem (${activeMounts.map((m) => `${m}/...`).join(' or ')}, e.g. ${examplePath}).`;
  }
  if (/\s/.test(path)) {
    return `${label} cannot contain spaces.`;
  }
  if (path.endsWith('/')) {
    return allowDirectory
      ? `${label} cannot end with "/".`
      : `${label} must point to a file, not a directory (cannot end with "/").`;
  }
  if (path.includes('//') || /(^|\/)\.\.?(\/|$)/.test(path)) {
    return `${label} cannot contain empty or relative ("." / "..") path segments.`;
  }
  const matchedMount = activeMounts.find(
    (mount) =>
      (allowDirectory && path === mount) ||
      (path.startsWith(`${mount}/`) && path.length > mount.length + 1)
  );
  if (!matchedMount) {
    const mountList = activeMounts.map((m) => `"${m}/"`).join(' or ');
    return `${label} must start with ${mountList} (e.g. ${examplePath}).`;
  }
  if (maxLength && path.length > maxLength) {
    return `${label} must be ${maxLength} characters or fewer.`;
  }
  return null;
}

function clampTooltipToViewport(container) {
  const tooltip = container?.querySelector('.tooltip-text');
  if (!tooltip) return;

  tooltip.style.setProperty('--tooltip-shift', '0px');
  const rect = tooltip.getBoundingClientRect();
  const margin = 12;
  const maxRight = window.innerWidth - margin;

  let shift = 0;
  if (rect.left < margin) {
    shift = margin - rect.left;
  } else if (rect.right > maxRight) {
    shift = maxRight - rect.right;
  }

  if (shift !== 0) {
    tooltip.style.setProperty('--tooltip-shift', `${Math.round(shift)}px`);
  }
}

function createSectionDirtyTracker(panelSelector) {
  const baseline = new Map();

  function getSections() {
    const panel = document.querySelector(panelSelector);
    if (!panel) return [];
    return Array.from(panel.querySelectorAll('details')).filter((details) =>
      details.querySelector(':scope > summary.form-section-title')
    );
  }

  function readFieldValue(el) {
    if (el.type === 'checkbox' || el.type === 'radio') {
      return Boolean(el.checked);
    }
    return String(el.value ?? '');
  }

  function snapshot() {
    baseline.clear();
    for (const details of getSections()) {
      const fields = Array.from(details.querySelectorAll('input, select, textarea'));
      baseline.set(
        details,
        fields.map((el) => readFieldValue(el))
      );
    }
  }

  function refresh() {
    for (const details of getSections()) {
      const summary = details.querySelector(':scope > summary.form-section-title');
      if (!summary) continue;

      const baseValues = baseline.get(details);
      const fields = Array.from(details.querySelectorAll('input, select, textarea'));
      let diffCount = 0;

      if (baseValues && baseValues.length === fields.length) {
        for (let i = 0; i < fields.length; i++) {
          if (readFieldValue(fields[i]) !== baseValues[i]) {
            diffCount++;
          }
        }
      }

      let badge = summary.querySelector('.section-modified-badge');
      if (diffCount > 0) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'section-modified-badge';
          badge.setAttribute('aria-live', 'polite');
          summary.appendChild(badge);
        }
        badge.textContent = `${diffCount} modified`;
        badge.hidden = false;
      } else if (badge) {
        badge.hidden = true;
      }
    }
  }

  return { snapshot, refresh };
}

function createStickySaveBar({ barId, targetPanelSelector, saveButtonId }) {
  const bar = document.getElementById(barId);
  const statusEl = bar?.querySelector('.sticky-save-status');
  const stickyBtn = bar?.querySelector('.sticky-save-btn');
  const realSaveBtn = document.getElementById(saveButtonId);
  const targetPanel = document.querySelector(targetPanelSelector);

  let isPanelVisible = true;
  let state = { type: null, message: '', disabled: false };

  function render() {
    if (!bar) return;
    const shouldShow = Boolean(state.type) && !isPanelVisible;
    bar.hidden = !shouldShow;
    if (!shouldShow) return;

    bar.classList.toggle('sticky-save-bar--warning', state.type === 'warning');
    bar.classList.toggle('sticky-save-bar--info', state.type === 'info');
    if (statusEl) statusEl.textContent = state.message;
    if (stickyBtn) {
      stickyBtn.disabled = Boolean(state.disabled || realSaveBtn?.disabled);
    }
  }

  if (stickyBtn && realSaveBtn) {
    stickyBtn.addEventListener('click', () => {
      realSaveBtn.click();
    });
  }

  if (targetPanel && typeof IntersectionObserver === 'function') {
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        isPanelVisible = entry.isIntersecting;
        render();
      },
      { threshold: 0.15 }
    );
    observer.observe(targetPanel);
  }

  return {
    setState(nextState) {
      state = nextState || { type: null, message: '', disabled: false };
      render();
    },
  };
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.tooltip-container').forEach((container) => {
    const update = () => clampTooltipToViewport(container);
    container.addEventListener('mouseenter', update);
    container.addEventListener('focusin', update);
    container.addEventListener('click', update);
  });
});
