// Shared analytics and utility helpers across NA6D Web Flasher pages
/* exported trackPostHog, trackException, trackGA, copyToClipboard */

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
