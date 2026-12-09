const { app, BrowserWindow, protocol, net, shell, Menu, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const DIST = path.join(__dirname, '..', 'dist');

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------
// true  = al iniciar, descarga en segundo plano todas las imágenes que falten
//         (la primera vez son unos 450 MB; se retoma si cierras la app).
// false = solo guarda en caché las imágenes que vayas viendo.
const AUTO_DOWNLOAD = true;
const DOWNLOAD_CONCURRENCY = 6; // descargas simultáneas
const PREFETCH_DELAY_MS = 3000; // espera tras abrir la ventana antes de descargar

// La app abre la web publicada, así siempre está actualizada. Lo que se
// descarga queda guardado en disco para poder usarla sin internet.
const SITE_HOST = 'harissabil.github.io';
const SITE_URL = `https://${SITE_HOST}/nso-icon-creator/`;
const CATALOG_URL = `${SITE_URL}catalog.json`;
const FALLBACK_URL = 'app://local/index.html'; // copia incluida en el .exe (solo si no hay nada guardado)

const CDN = 'https://cdn.jsdelivr.net/gh/henry-debruin/nso-icons@main';
const BANNER_OVERRIDES = [
  'https://www.nintendo.co.jp/common/v2/img/ncommon/_common/logo/switch.svg',
  'https://upload.wikimedia.org/wikipedia/commons/c/c9/Nintendo_Switch_2_logo.svg',
];
const PART_KINDS = ['frames', 'characters', 'backgrounds'];

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

// ---------------------------------------------------------------------------
// Caché en disco
// ---------------------------------------------------------------------------
let cacheDir = null;
let userAgent = '';
let offlineUntil = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const markOffline = () => {
  offlineUntil = Date.now() + 60000;
};
const isMarkedOffline = () => Date.now() < offlineUntil;

function normUrl(url) {
  return new URL(url).href;
}

function cachePaths(url) {
  const key = crypto.createHash('sha256').update(normUrl(url)).digest('hex');
  return {
    bin: path.join(cacheDir, `${key}.bin`),
    meta: path.join(cacheDir, `${key}.json`),
  };
}

async function isCached(url) {
  try {
    const p = cachePaths(url);
    await fs.promises.access(p.bin);
    await fs.promises.access(p.meta);
    return true;
  } catch {
    return false;
  }
}

async function readCached(url) {
  try {
    const p = cachePaths(url);
    const meta = JSON.parse(await fs.promises.readFile(p.meta, 'utf8'));
    const data = await fs.promises.readFile(p.bin);
    return { data, contentType: meta.contentType };
  } catch {
    return null;
  }
}

async function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.promises.writeFile(tmp, data);
  await fs.promises.rename(tmp, file);
}

async function writeCached(url, data, contentType) {
  try {
    const p = cachePaths(url);
    await writeFileAtomic(p.bin, data);
    // El .json se escribe al final: sin él, el archivo cuenta como no guardado.
    await writeFileAtomic(p.meta, JSON.stringify({ url: normUrl(url), contentType }));
  } catch {
    // Si no se puede guardar, la app sigue funcionando sin caché.
  }
}

function makeResponse(data, contentType, isImage) {
  const headers = { 'content-type': contentType };
  if (isImage) {
    // Necesario porque las imágenes se cargan con crossOrigin='anonymous'.
    headers['access-control-allow-origin'] = '*';
    headers['cache-control'] = 'public, max-age=31536000';
  } else {
    headers['cache-control'] = 'no-cache';
  }
  return new Response(data, { status: 200, headers });
}

async function downloadBytes(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await net.fetch(url, {
      bypassCustomProtocolHandlers: true,
      signal: ctrl.signal,
      headers: userAgent ? { 'user-agent': userAgent } : {},
    });
    const contentType = res.headers.get('content-type') || '';
    const data = res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null;
    return { status: res.status, contentType, data };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Archivos de la web (HTML, JS, CSS, catálogo): primero internet, si no hay, la copia guardada
// ---------------------------------------------------------------------------
async function getSite(url, { cacheFirst = false } = {}) {
  if (cacheFirst) {
    const c = await readCached(url);
    if (c) return makeResponse(c.data, c.contentType, false);
  }
  if (!isMarkedOffline()) {
    try {
      const r = await downloadBytes(url, 5000);
      if (r.status === 200 && r.data) {
        const type = r.contentType || 'application/octet-stream';
        await writeCached(url, r.data, type);
        return makeResponse(r.data, type, false);
      }
      const c = await readCached(url);
      if (c && r.status >= 500) return makeResponse(c.data, c.contentType, false);
      return new Response(null, { status: r.status >= 200 && r.status <= 599 ? r.status : 502 });
    } catch {
      markOffline();
    }
  }
  const c = await readCached(url);
  return c ? makeResponse(c.data, c.contentType, false) : null;
}

// ---------------------------------------------------------------------------
// Imágenes: primero la copia guardada; si no existe, internet (con reintentos)
// ---------------------------------------------------------------------------
async function handleImage(request) {
  const cached = await readCached(request.url);
  if (cached) return makeResponse(cached.data, cached.contentType, true);

  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 500);
    try {
      const res = await net.fetch(request, { bypassCustomProtocolHandlers: true });
      const contentType = res.headers.get('content-type') || '';
      if (res.status === 200 && contentType.startsWith('image/')) {
        const data = Buffer.from(await res.arrayBuffer());
        await writeCached(request.url, data, contentType);
        return makeResponse(data, contentType, true);
      }
      // Errores temporales (429 / 5xx): se reintenta. El resto se devuelve tal cual.
      if (res.status !== 429 && res.status < 500) return res;
      last = res;
    } catch {
      last = null;
    }
  }
  return last ?? new Response(null, { status: 504 });
}

// Todas las peticiones https de la página pasan por aquí.
async function handleRemote(request) {
  if (request.method !== 'GET') {
    return net.fetch(request, { bypassCustomProtocolHandlers: true });
  }
  const url = new URL(request.url);
  if (url.host === SITE_HOST) {
    // Los archivos con hash en /assets/ nunca cambian: se sirven de la copia si existe.
    const res = await getSite(request.url, { cacheFirst: url.pathname.includes('/assets/') });
    return res ?? new Response(null, { status: 504 });
  }
  return handleImage(request);
}

// ---------------------------------------------------------------------------
// Descarga en segundo plano de las imágenes que faltan
// ---------------------------------------------------------------------------
function validCatalog(c) {
  return Boolean(
    c &&
      Array.isArray(c.categories) &&
      c.categories.length > 0 &&
      c.categories.every((x) => x && typeof x.slug === 'string'),
  );
}

async function loadLiveCatalog() {
  try {
    const res = await getSite(CATALOG_URL);
    if (!res || res.status !== 200) return null;
    const catalog = await res.json();
    return validCatalog(catalog) ? catalog : null;
  } catch {
    return null;
  }
}

function collectImageUrls(catalog) {
  const banners = [...BANNER_OVERRIDES];
  const parts = [];
  for (const c of catalog.categories) {
    if (typeof c.bannerUrl === 'string' && c.bannerUrl) banners.push(c.bannerUrl);
    for (const kind of PART_KINDS) {
      for (const file of Array.isArray(c[kind]) ? c[kind] : []) {
        parts.push(`${CDN}/${encodeURI(c.slug)}/${kind}/${encodeURI(file)}`);
      }
    }
  }
  const out = new Set();
  for (const u of [...banners, ...parts]) {
    try {
      const href = normUrl(u);
      if (href.startsWith('https://')) out.add(href);
    } catch {
      // URL inválida: se ignora.
    }
  }
  return [...out];
}

async function downloadOne(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { status, contentType, data } = await downloadBytes(url, 20000);
      if (status === 200 && data && contentType.startsWith('image/')) {
        await writeCached(url, data, contentType);
        return 'ok';
      }
      if (status === 404) return 'skip';
    } catch {
      // Se reintenta una vez.
    }
  }
  return 'fail';
}

async function prefetchImages(win) {
  const catalog = await loadLiveCatalog();
  if (!catalog || win.isDestroyed()) return;

  const pending = [];
  for (const u of collectImageUrls(catalog)) {
    if (!(await isCached(u))) pending.push(u);
  }
  if (pending.length === 0) return;

  const total = pending.length;
  let next = 0;
  let done = 0;
  let consecutiveFails = 0;
  let stop = false;

  const report = () => {
    if (win.isDestroyed()) return;
    win.setProgressBar(done / total);
    if (done % 10 === 0 || done === total) {
      win.setTitle(`NSO Icon Creator - descargando imágenes ${done}/${total}`);
    }
  };
  report();

  const worker = async () => {
    while (!stop) {
      if (win.isDestroyed()) {
        stop = true;
        return;
      }
      const i = next++;
      if (i >= total) return;
      const result = await downloadOne(pending[i]);
      if (result === 'fail') {
        // Varios fallos seguidos = sin internet: se detiene y se reanuda en el próximo inicio.
        if (++consecutiveFails >= 8) stop = true;
      } else {
        consecutiveFails = 0;
      }
      done++;
      report();
    }
  };

  await Promise.all(Array.from({ length: DOWNLOAD_CONCURRENCY }, worker));

  if (!win.isDestroyed()) {
    win.setProgressBar(-1);
    win.setTitle('NSO Icon Creator');
  }
}

// ---------------------------------------------------------------------------
// Ventana
// ---------------------------------------------------------------------------
function isInternal(url) {
  return url.startsWith(SITE_URL) || url.startsWith('app://');
}

function createWindow(startUrl) {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    backgroundColor: '#000000',
    title: 'NSO Icon Creator',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // El título de la ventana se queda fijo (la web trae uno muy largo).
  win.on('page-title-updated', (event) => event.preventDefault());

  // F11: pantalla completa. F12: herramientas de desarrollo (para depurar).
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (input.key === 'F12') {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!isInternal(url)) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });

  win.loadURL(startUrl);
  return win;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);

    // Algunos CDN de imágenes rechazan el user-agent por defecto de Electron.
    userAgent = session.defaultSession
      .getUserAgent()
      .replace(/\s*Electron\/\S+/i, '')
      .replace(/(\(KHTML, like Gecko\))\s+\S+\/\S+(\s+Chrome\/)/, '$1$2');
    session.defaultSession.setUserAgent(userAgent);

    // Carpeta de la caché (dentro de los datos de la app).
    cacheDir = path.join(app.getPath('userData'), 'image-cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    protocol.handle('https', handleRemote);

    // Copia de respaldo incluida en el .exe.
    protocol.handle('app', (request) => {
      const { pathname } = new URL(request.url);
      let rel = decodeURIComponent(pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      const filePath = path.normalize(path.join(DIST, rel));
      if (!filePath.startsWith(DIST)) {
        return new Response('Forbidden', { status: 403 });
      }
      return net.fetch(pathToFileURL(filePath).toString());
    });

    // Con internet baja la web actual; sin internet usa la última copia guardada.
    // Solo si nunca se guardó nada y no hay internet se abre la copia incluida en el .exe.
    const home = await getSite(SITE_URL);
    const siteOk = Boolean(home && home.status === 200);

    const win = createWindow(siteOk ? SITE_URL : FALLBACK_URL);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(siteOk ? SITE_URL : FALLBACK_URL);
    });

    if (AUTO_DOWNLOAD && siteOk) {
      win.webContents.once('did-finish-load', () => {
        setTimeout(() => {
          prefetchImages(win).catch(() => {});
        }, PREFETCH_DELAY_MS);
      });
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
