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
    // El avance se muestra solo en el título de la ventana (nada en la barra de tareas).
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
    win.setTitle('NSO Icon Creator');
  }
}

// ---------------------------------------------------------------------------
// Ventana
// ---------------------------------------------------------------------------
// Selector de formato al exportar: la web descarga un PNG; aquí se pregunta si
// guardarlo como JPG (predeterminado, con fondo blanco) o como PNG (transparente).
// Esta función se ejecuta DENTRO de la página, así que no puede usar nada del resto del archivo.
// <<EXPORT_PATCH_START>>
function installExportPatch() {
  if (window.__nsoExportPatch) return;
  window.__nsoExportPatch = true;

  const nativeClick = HTMLAnchorElement.prototype.click;
  let busy = false;
  let modalKeyHandler = null;

  // El mando de la web envía teclas con window.dispatchEvent(...): mientras el selector
  // está abierto se desvían al selector para que la web no las reciba.
  const nativeDispatch = window.dispatchEvent;
  window.dispatchEvent = function (event) {
    if (modalKeyHandler && event instanceof KeyboardEvent) {
      modalKeyHandler(event);
      return true;
    }
    return nativeDispatch.call(this, event);
  };

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    nativeClick.call(a);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // JPG no admite transparencia: se pinta sobre fondo blanco.
  async function toJpeg(pngBlob) {
    const bitmap = await createImageBitmap(pngBlob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    if (bitmap.close) bitmap.close();
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('jpeg'))), 'image/jpeg', 0.95);
    });
  }

  function askFormat() {
    return new Promise((resolve) => {
      const options = [
        { id: 'jpg', title: 'JPG', note: 'Fondo blanco · predeterminado' },
        { id: 'png', title: 'PNG', note: 'Fondo transparente' },
      ];
      let index = 0;
      let finished = false;

      const overlay = document.createElement('div');
      overlay.id = 'nso-export-modal';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;' +
        'justify-content:center;background:rgba(0,0,0,.72);' +
        'font-family:system-ui,"Segoe UI",Roboto,sans-serif;';

      const card = document.createElement('div');
      card.style.cssText =
        'width:min(92vw,420px);box-sizing:border-box;padding:24px;border-radius:14px;' +
        'background:#1e1e1e;color:#fff;border:1px solid #3a3a3a;' +
        'box-shadow:0 18px 60px rgba(0,0,0,.6);';

      const heading = document.createElement('div');
      heading.textContent = 'Guardar icono como';
      heading.style.cssText = 'font-size:20px;font-weight:600;margin-bottom:16px;';

      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:12px;';

      const hint = document.createElement('div');
      hint.textContent = 'Enter: aceptar · ← →: cambiar · Esc: cancelar';
      hint.style.cssText = 'margin-top:14px;font-size:12px;color:#9a9a9a;text-align:center;';

      function select(i) {
        index = i;
        buttons.forEach((b, n) => {
          const on = n === i;
          b.style.borderColor = on ? '#2ee6ff' : '#444';
          b.style.background = on ? '#16343a' : '#2b2b2b';
        });
        buttons[i].focus({ preventScroll: true });
      }

      function finish(result) {
        if (finished) return;
        finished = true;
        modalKeyHandler = null;
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('keyup', onKey, true);
        window.removeEventListener('keypress', onKey, true);
        overlay.remove();
        resolve(result);
      }

      // Se captura el teclado (y el mando, que envía teclas simuladas) para que la web
      // no reaccione mientras el selector está abierto.
      function onKey(e) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.type !== 'keydown' || e.repeat) return;
        const k = String(e.key).toLowerCase();
        if (k === 'escape' || k === 'backspace') finish(null);
        else if (k === 'enter' || k === ' ') finish(options[index].id);
        else if (k === 'j') finish('jpg');
        else if (k === 'p') finish('png');
        else if (k === 'arrowleft' || k === 'arrowup' || k === 'a' || k === 'w') select(0);
        else if (k === 'arrowright' || k === 'arrowdown' || k === 'd' || k === 's') select(1);
        else if (k === 'tab') select(1 - index);
      }

      const buttons = options.map((opt, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.style.cssText =
          'flex:1;padding:14px 10px;border-radius:10px;border:2px solid #444;background:#2b2b2b;' +
          'color:#fff;cursor:pointer;text-align:center;outline:none;font-family:inherit;';
        const t = document.createElement('div');
        t.textContent = opt.title;
        t.style.cssText = 'font-size:24px;font-weight:700;';
        const n = document.createElement('div');
        n.textContent = opt.note;
        n.style.cssText = 'font-size:12px;color:#a8a8a8;margin-top:4px;';
        b.append(t, n);
        b.addEventListener('mouseenter', () => select(i));
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          finish(opt.id);
        });
        return b;
      });

      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) finish(null);
      });

      buttons.forEach((b) => row.appendChild(b));
      card.append(heading, row, hint);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('keyup', onKey, true);
      window.addEventListener('keypress', onKey, true);
      modalKeyHandler = onKey;
      select(0);
    });
  }

  // La web descarga con un <a download href="blob:..."> y a.click(): se intercepta solo si es un PNG.
  HTMLAnchorElement.prototype.click = function () {
    const anchor = this;
    if (!anchor.download || !String(anchor.href).startsWith('blob:')) {
      return nativeClick.call(anchor);
    }
    if (busy) return;
    busy = true;
    (async () => {
      let png = null;
      try {
        const blob = await (await fetch(anchor.href)).blob();
        if (blob.type === 'image/png') png = blob;
      } catch (e) {
        png = null;
      }
      if (!png) {
        busy = false;
        nativeClick.call(anchor);
        return;
      }
      const base = (anchor.download || 'nso-icon.png').replace(/\.[^./\\]+$/, '') || 'nso-icon';
      try {
        const choice = await askFormat();
        if (choice === 'png') saveBlob(png, `${base}.png`);
        else if (choice === 'jpg') saveBlob(await toJpeg(png), `${base}.jpg`);
      } catch (e) {
        saveBlob(png, `${base}.png`); // si algo falla, se guarda el PNG original
      } finally {
        busy = false;
      }
    })();
  };
}
// <<EXPORT_PATCH_END>>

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

  // Instala el selector JPG/PNG en cada carga de página.
  win.webContents.on('dom-ready', () => {
    win.webContents.executeJavaScript(`(${installExportPatch.toString()})()`).catch(() => {});
  });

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
