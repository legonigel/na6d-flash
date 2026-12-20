const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { minify } = require('html-minifier-terser');

// Helper to recursively copy directories (ensures compatibility across OS versions)
function copyRecursiveSync(src, dest) {
  const exists = fs.existsSync(src);
  const stats = exists && fs.statSync(src);
  const isDirectory = exists && stats.isDirectory();
  if (isDirectory) {
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
    }
    fs.readdirSync(src).forEach((childItemName) => {
      copyRecursiveSync(path.join(src, childItemName), path.join(dest, childItemName));
    });
  } else {
    fs.copyFileSync(src, dest);
  }
}

async function runBuild() {
  console.log('Building and minifying assets...');

  const isDev =
    process.env.WRANGLER_COMMAND === 'dev' ||
    process.argv.includes('--dev') ||
    process.env.NODE_ENV === 'development';
  if (isDev) {
    console.log('Running in development mode: Minification disabled, source maps enabled.');
  }

  // 1. Clean dist/ contents without deleting the folder itself (prevents Windows EPERM watch issues)
  if (fs.existsSync('dist')) {
    const files = fs.readdirSync('dist');
    for (const file of files) {
      fs.rmSync(path.join('dist', file), { recursive: true, force: true });
    }
  } else {
    fs.mkdirSync('dist', { recursive: true });
  }

  // 2. Retrieve git commit hash
  let commitHash = 'dev';
  try {
    const { execSync } = require('child_process');
    commitHash = execSync('git rev-parse --short HEAD').toString().trim();
  } catch (e) {
    console.warn('Could not get git commit hash, defaulting to "dev":', e.message);
  }

  // 3. Load firmware manifest for build-time injection
  let firmwareManifest = { aioc: [], opentnc: [] };
  const manifestPath = path.join('src', 'firmware', 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      firmwareManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      console.warn('Could not parse src/firmware/manifest.json:', e.message);
    }
  }

  const escapeHtml = (str) =>
    String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const escapeJsonForScript = (data) => JSON.stringify(data).replace(/</g, '\\u003c');

  const formatFirmwareSize = (bytes) => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes >= 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    return `${(bytes / 1024).toFixed(1)} KB`;
  };

  const renderReleaseMetaHtml = (sha256, size) => {
    if (!sha256 && !size) return '';
    const parts = [];
    if (size) {
      parts.push(
        `<span class="release-meta-item">Size: <strong>${escapeHtml(formatFirmwareSize(size))}</strong></span>`
      );
    }
    if (sha256) {
      const safeHash = escapeHtml(sha256);
      const shortHash = `${safeHash.slice(0, 12)}…${safeHash.slice(-8)}`;
      parts.push(
        `<span class="release-meta-item">SHA-256: <code title="${safeHash}">${shortHash}</code> <button type="button" class="btn-copy-hash" data-copy-text="${safeHash}" aria-label="Copy full SHA-256 checksum">Copy</button></span>`
      );
    }
    return `<div class="release-notes-meta">${parts.join('')}</div>`;
  };

  // Build AIOC HTML snippets
  const aiocEntries = Array.isArray(firmwareManifest.aioc) ? firmwareManifest.aioc : [];
  const aiocRecommended = aiocEntries.find((e) => e.recommended) || aiocEntries[0] || null;
  const aiocOptionsHtml = [
    ...aiocEntries.map((entry) => {
      const recSuffix = entry.recommended ? ' (Recommended)' : '';
      const selectedAttr = entry.recommended ? ' selected' : '';
      return `<option value="${escapeHtml(entry.file)}"${selectedAttr}>AIOC Firmware ${escapeHtml(entry.tag)}${recSuffix}</option>`;
    }),
    '<option value="custom">Choose Local File...</option>',
  ].join('\n                ');

  let aiocReleaseNotesHtml = '';
  if (aiocRecommended) {
    const highlights = Array.isArray(aiocRecommended.highlights)
      ? [...aiocRecommended.highlights]
      : [];
    if (highlights.length === 0 && aiocRecommended.releaseUrl) {
      highlights.push(
        `See full changelog on <a href="${escapeHtml(aiocRecommended.releaseUrl)}" target="_blank" rel="noopener noreferrer">GitHub</a>.`
      );
    }
    const highlightsHtml = highlights.map((h) => `<li>${h}</li>`).join('\n                ');
    const aiocMetaHtml = renderReleaseMetaHtml(aiocRecommended.sha256, aiocRecommended.size);
    aiocReleaseNotesHtml = `<div class="release-notes-header">
                <span class="release-notes-version">${escapeHtml(aiocRecommended.tag)}</span>
                <span class="release-notes-date">${escapeHtml(aiocRecommended.date || '')}</span>
              </div>
              <ul class="release-notes-list">
                ${highlightsHtml}
              </ul>
              ${aiocMetaHtml}`;
  }
  const aiocManifestScript = `<script id="aioc-manifest" type="application/json">${escapeJsonForScript(aiocEntries)}</script>`;

  // Build OpenTNC HTML snippets
  const opentncEntries = Array.isArray(firmwareManifest.opentnc) ? firmwareManifest.opentnc : [];
  const opentncRecommended = opentncEntries.find((e) => e.recommended) || opentncEntries[0] || null;
  const opentncOptionsHtml = [
    ...opentncEntries.map((entry) => {
      const dateSuffix = entry.isoDate ? ` (${entry.isoDate})` : '';
      const recSuffix = entry.recommended ? ' — Recommended' : '';
      const selectedAttr = entry.recommended ? ' selected' : '';
      return `<option value="${escapeHtml(entry.version)}"${selectedAttr}>OpenTNC ${escapeHtml(entry.tag)}${escapeHtml(dateSuffix)}${recSuffix}</option>`;
    }),
    '<option value="custom">Choose Local File...</option>',
  ].join('\n                ');

  let opentncReleaseNotesHtml = '';
  if (opentncRecommended) {
    const defaultBoardFile = (opentncRecommended.boards && opentncRecommended.boards.na6d) || '';
    const defaultFileName = defaultBoardFile ? path.basename(defaultBoardFile) : '—';
    const releaseUrl = opentncRecommended.releaseUrl || 'https://gitlab.com/davidplatt/opentnc';
    const defaultMeta = (opentncRecommended.boardMeta && opentncRecommended.boardMeta.na6d) || {};
    const opentncMetaHtml = renderReleaseMetaHtml(defaultMeta.sha256, defaultMeta.size);
    opentncReleaseNotesHtml = `<div class="release-notes-header">
                <span class="release-notes-version">${escapeHtml(opentncRecommended.tag)}</span>
                <span class="release-notes-date">${escapeHtml(opentncRecommended.date || '')}</span>
              </div>
              <ul class="release-notes-list">
                <li>
                  Target build:
                  <strong id="selected-build-label">${escapeHtml(defaultFileName)}</strong>
                </li>
                <li>
                  See full changelog and source code on
                  <a
                    href="${escapeHtml(releaseUrl)}"
                    target="_blank"
                    rel="noopener noreferrer"
                    >GitLab</a
                  >.
                </li>
              </ul>
              ${opentncMetaHtml}`;
  }
  const opentncManifestScript = `<script id="opentnc-manifest" type="application/json">${escapeJsonForScript(opentncEntries)}</script>`;

  // 4. Assemble HTML pages from layouts and templates
  const layoutPath = path.join('src', 'templates', 'layout.html');
  const pagesDir = path.join('src', 'pages');

  if (fs.existsSync(layoutPath) && fs.existsSync(pagesDir)) {
    const layoutTemplate = fs.readFileSync(layoutPath, 'utf8');
    const pageFiles = fs.readdirSync(pagesDir).filter((file) => file.endsWith('.html'));

    for (const file of pageFiles) {
      const pagePath = path.join(pagesDir, file);
      const pageRawContent = fs.readFileSync(pagePath, 'utf8');

      // Parse frontmatter and templates
      let meta = {};
      let body = pageRawContent;
      const frontmatterMatch = pageRawContent.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
      if (frontmatterMatch) {
        const yamlStr = frontmatterMatch[1];
        body = frontmatterMatch[2];
        yamlStr.split(/\r?\n/).forEach((line) => {
          const parts = line.split(':');
          if (parts.length >= 2) {
            const key = parts[0].trim();
            const val = parts
              .slice(1)
              .join(':')
              .trim()
              .replace(/^['"]|['"]$/g, '');
            meta[key] = val;
          }
        });
      }

      const headMatch = body.match(/<template\s+id="head">([\s\S]*?)<\/template>/i);
      const contentMatch = body.match(/<template\s+id="content">([\s\S]*?)<\/template>/i);

      const head = headMatch ? headMatch[1].trim() : '';
      const pageContent = contentMatch ? contentMatch[1].trim() : '';

      // Assemble page (use replacer functions so '$' in content is never treated as a backreference)
      let pageHtml = layoutTemplate;
      pageHtml = pageHtml.replace(/\{\{title\}\}/g, () => meta.title || 'NA6D');
      pageHtml = pageHtml.replace(/\{\{description\}\}/g, () => meta.description || '');
      pageHtml = pageHtml.replace(/\{\{canonical\}\}/g, () => meta.canonical || '');
      pageHtml = pageHtml.replace(/\{\{head\}\}/g, () => head || '');
      pageHtml = pageHtml.replace(/\{\{content\}\}/g, () => pageContent || '');
      pageHtml = pageHtml.replace(/\{\{active_aioc\}\}/g, () =>
        file === 'index.html' ? ' active' : ''
      );
      pageHtml = pageHtml.replace(/\{\{active_opentnc\}\}/g, () =>
        file === 'opentnc.html' ? ' active' : ''
      );
      pageHtml = pageHtml.replace(/\{\{aria_current_aioc\}\}/g, () =>
        file === 'index.html' ? ' aria-current="page"' : ''
      );
      pageHtml = pageHtml.replace(/\{\{aria_current_opentnc\}\}/g, () =>
        file === 'opentnc.html' ? ' aria-current="page"' : ''
      );

      // Replace version commit hash and firmware manifest placeholders
      pageHtml = pageHtml.replace(/%%COMMIT_HASH%%/g, () => commitHash);
      pageHtml = pageHtml.replace(/\{\{aioc_firmware_options\}\}/g, () => aiocOptionsHtml);
      pageHtml = pageHtml.replace(/\{\{aioc_release_notes\}\}/g, () => aiocReleaseNotesHtml);
      pageHtml = pageHtml.replace(/\{\{aioc_manifest_json\}\}/g, () => aiocManifestScript);
      pageHtml = pageHtml.replace(/\{\{opentnc_firmware_options\}\}/g, () => opentncOptionsHtml);
      pageHtml = pageHtml.replace(/\{\{opentnc_release_notes\}\}/g, () => opentncReleaseNotesHtml);
      pageHtml = pageHtml.replace(/\{\{opentnc_manifest_json\}\}/g, () => opentncManifestScript);

      // Minify HTML if in production mode
      if (!isDev) {
        try {
          pageHtml = await minify(pageHtml, {
            collapseWhitespace: true,
            removeComments: true,
            minifyJS: true,
            minifyCSS: true,
            removeAttributeQuotes: false,
            removeRedundantAttributes: true,
            useShortDoctype: true,
            removeEmptyAttributes: true,
            removeOptionalTags: false,
          });
        } catch (minError) {
          console.warn(
            `Failed to minify HTML for ${file}, writing unminified instead:`,
            minError.message
          );
        }
      }

      // Write to dist/
      fs.writeFileSync(path.join('dist', file), pageHtml, 'utf8');
      console.log(`Assembled page: ${file}`);
    }
  } else {
    console.warn('Layout template or pages directory not found, skipping HTML assembly.');
  }

  // Copy other static assets
  const staticFiles = [
    '_headers',
    'favicon.png',
    'logo.svg',
    'favicon-96x96.png',
    'favicon.svg',
    'favicon.ico',
    'apple-touch-icon.png',
    'site.webmanifest',
    'web-app-manifest-192x192.png',
    'web-app-manifest-512x512.png',
  ];
  staticFiles.forEach((file) => {
    const srcPath = path.join('src', file);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join('dist', file));
    }
  });

  const firmwareDir = path.join('src', 'firmware');
  if (fs.existsSync(firmwareDir)) {
    copyRecursiveSync(firmwareDir, path.join('dist', 'firmware'));
  }

  // 3. Minify JS and CSS using esbuild (without bundling to preserve individual global scopes)
  await esbuild.build({
    entryPoints: [
      'src/shared.js',
      'src/app.js',
      'src/opentnc-serial.js',
      'src/opentnc-config.js',
      'src/opentnc-files.js',
      'src/opentnc-test.js',
      'src/opentnc.js',
      'src/dfu.js',
      'src/dfuse.js',
      'src/FileSaver.js',
      'src/test-util.js',
      'src/index.css',
    ],
    bundle: false,
    minify: !isDev,
    sourcemap: true,
    outdir: 'dist',
    logLevel: 'info',
  });

  // 4. Generate sitemap.xml and robots.txt
  generateSitemapAndRobots();

  // 5. PostHog Source Map Injection and Upload (only during wrangler deploy)
  if (process.env.WRANGLER_COMMAND === 'deploy') {
    // Try to load .env variables if they exist
    if (fs.existsSync('.env')) {
      const envContent = fs.readFileSync('.env', 'utf8');
      envContent.split('\n').forEach((line) => {
        const parts = line.trim().split('=');
        if (parts.length >= 2) {
          const key = parts[0].trim();
          const val = parts
            .slice(1)
            .join('=')
            .trim()
            .replace(/^['"]|['"]$/g, '');
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      });
    }

    const apiKey = process.env.POSTHOG_CLI_API_KEY;
    const projectId = process.env.POSTHOG_CLI_PROJECT_ID;

    if (apiKey && projectId) {
      try {
        const { execSync } = require('child_process');
        console.log('Injecting PostHog release metadata...');
        execSync('npx @posthog/cli sourcemap inject --directory dist', { stdio: 'inherit' });

        console.log('Uploading source maps to PostHog...');
        execSync(
          `npx @posthog/cli sourcemap upload --directory dist --release-name na6d-flash --release-version ${commitHash}`,
          { stdio: 'inherit' }
        );
      } catch (err) {
        console.error('PostHog source map integration failed:', err.message);
      }
    } else {
      console.log(
        'PostHog source maps upload skipped: POSTHOG_CLI_API_KEY or POSTHOG_CLI_PROJECT_ID not set in build environment.'
      );
    }
  }

  console.log('Build completed successfully!');
}

function generateSitemapAndRobots() {
  const baseUrl = 'https://flash.na6d.com';
  const distDir = 'dist';

  if (!fs.existsSync(distDir)) {
    fs.mkdirSync(distDir, { recursive: true });
  }

  // Find all .html files in dist/
  const files = fs.readdirSync(distDir);
  const htmlFiles = files.filter((file) => file.endsWith('.html'));

  let sitemapEntries = '';

  htmlFiles.forEach((file) => {
    const filePath = path.join(distDir, file);
    const stats = fs.statSync(filePath);
    const lastmod = stats.mtime.toISOString().split('T')[0];

    // Map filename to clean URL path matching Cloudflare Static Assets html_handling
    const urlPath = file === 'index.html' ? '/' : '/' + file.replace(/\.html$/, '');

    const url = `${baseUrl}${urlPath}`;
    const priority = file === 'index.html' ? '1.0' : '0.8';
    const changefreq = 'monthly';

    sitemapEntries += `  <url>
    <loc>${url}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>
  </url>\n`;
  });

  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapEntries}</urlset>`;

  fs.writeFileSync(path.join(distDir, 'sitemap.xml'), sitemapXml.trim() + '\n');
  console.log('Generated sitemap.xml');

  const robotsTxt = `User-agent: *
Allow: /

Sitemap: ${baseUrl}/sitemap.xml
`;

  fs.writeFileSync(path.join(distDir, 'robots.txt'), robotsTxt);
  console.log('Generated robots.txt');
}

runBuild().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
