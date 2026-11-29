// cncmaps-ts local web UI backend.
// Minimal Node http server (no external deps). Serves the static frontend,
// accepts uploaded maps, and runs the renderer CLI as a child process,
// streaming progress back as a NDJSON stream and the result image URL.
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATIC_DIR = path.join(ROOT, 'src', 'web', 'static');
// Scratch dir for the renderer's PNG/JPEG while it is being produced. It is a
// transient temp location, NOT the project/local directory, and the final bytes
// are served from an in-memory cache and the file removed right after.
const SCRATCH_DIR = process.env.CNCMAPS_WEB_SCRATCH || path.join(os.tmpdir(), 'cncmaps-render');
const UPLOAD_DIR = process.env.CNCMAPS_WEB_UPLOAD || path.join(os.tmpdir(), 'cncmaps-uploads');
// Server-side game data directories (deployed copies). When set, uploaded-map
// renders use them as --mixdir so clients never need to supply their own path.
// CNCMAPS_GAME_DIRS accepts several dirs separated by ';' (e.g. one per engine:
// RA2/YR install; TS/FS install). CNCMAPS_GAME_DIR is kept as a single-dir alias.
const GAME_DIRS = (process.env.CNCMAPS_GAME_DIRS || '')
  .split(';')
  .map((s) => s.trim())
  .filter((s) => s !== '');
if (GAME_DIRS.length === 0 && process.env.CNCMAPS_GAME_DIR) GAME_DIRS.push(process.env.CNCMAPS_GAME_DIR);
const CLI_JS = path.join(ROOT, 'dist', 'cli.js');
const RENDER_WORKER_JS = path.join(ROOT, 'src', 'web', 'render-worker.mjs');
// Long-lived render workers keep a parsed VirtualFileSystem per game folder, so repeated
// renders skip the archive scan. Set CNCMAPS_WEB_POOL=0 to go back to one child per job.
const USE_POOL = process.env.CNCMAPS_WEB_POOL !== '0';
const PORT = clampInt(process.env.CNCMAPS_WEB_PORT, 1, 65535, 5173);
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
// JSON control bodies are tiny; without a cap any local page can make the server
// buffer an arbitrary body in memory.
const MAX_BODY_BYTES = 256 * 1024;
// Refuse renders whose full canvas would not fit. Downscaled (banded) previews
// only allocate one strip, so this applies only when no preview width is set.
const MAX_SURFACE_PIXELS = clampInt(process.env.CNCMAPS_MAX_SURFACE_PIXELS, 0, Number.MAX_SAFE_INTEGER, 200_000_000);
const MAX_RENDER_JOBS = clampInt(process.env.CNCMAPS_MAX_RENDER_JOBS, 1, 16, 2);
const RENDER_TIMEOUT_MS = clampInt(process.env.CNCMAPS_RENDER_TIMEOUT_MS, 60_000, 6 * 60 * 60 * 1000, 30 * 60 * 1000);
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const UPLOAD_MAX_FILES = 200;
const UPLOAD_MAX_TOTAL_BYTES = clampInt(process.env.CNCMAPS_MAX_UPLOAD_BYTES, 64 * 1024 * 1024, 16 * 1024 * 1024 * 1024, 1024 * 1024 * 1024);
const IMAGE_TTL_MS = 30 * 60 * 1000;
const IMAGE_MAX = 16;
// A 500x500 map renders to a ~250 MB PNG; its downscaled preview adds ~10-15 MB. A 256 MB
// budget made the preview insertion evict the full-size image it belongs to, which broke both
// the download and the preview of the newest render.
const IMAGE_MAX_BYTES = clampInt(process.env.CNCMAPS_IMAGE_CACHE_BYTES, 16 * 1024 * 1024, 4 * 1024 * 1024 * 1024, 1024 * 1024 * 1024);
const RENDER_QUEUE_MAX = clampInt(process.env.CNCMAPS_RENDER_QUEUE_MAX, 1, 1024, 64);
// When the same map bytes are rendered again with identical parameters, copy the previously
// produced image instead of rendering it again. On by default; set CNCMAPS_RENDER_CACHE=0 to
// disable it.
const RESULT_CACHE_ENV = String(process.env.CNCMAPS_RENDER_CACHE ?? '').trim();
const RESULT_CACHE = RESULT_CACHE_ENV === '' ? true : /^(1|true|yes|on)$/i.test(RESULT_CACHE_ENV);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

// Uploaded maps: token -> { file, name, at }
const mapTokens = new Map();
function mapTokenPut(token, data) { mapTokens.set(token, data); }
function mapTokenGet(token) {
  const e = mapTokens.get(token);
  if (!e) return null;
  if (Date.now() - e.at > UPLOAD_TTL_MS) {
    mapTokens.delete(token);
    try { fs.unlinkSync(e.file); } catch { /* ignore */ }
    return null;
  }
  return e;
}

function removeUploadFile(file) {
  try { fs.unlinkSync(file); } catch { /* ignore */ }
}

/** A file evicted by the count/TTL sweep must not leave a token pointing at it. */
function dropTokensForFile(file) {
  for (const [token, e] of mapTokens) if (e.file === file) mapTokens.delete(token);
}

/** Delete expired uploads and files left behind by earlier runs. The old server only
 * removed a file when its token was looked up, so an upload that was never rendered
 * stayed on disk forever (and across restarts). */
function activeUploadFiles() {
  const inUse = new Set();
  for (const job of renderQueue) if (job.uploadFile) inUse.add(job.uploadFile);
  for (const job of renderJobs.values()) if (job.uploadFile) inUse.add(job.uploadFile);
  return inUse;
}

function sweepUploads() {
  const now = Date.now();
  const inUse = activeUploadFiles();
  for (const [token, e] of mapTokens) {
    if (now - e.at > UPLOAD_TTL_MS && !inUse.has(e.file)) {
      mapTokens.delete(token);
      removeUploadFile(e.file);
    }
  }
  let files = [];
  try {
    files = fs.readdirSync(UPLOAD_DIR)
      .filter((f) => /\.(map|yrm|mpr)$/i.test(f))
      .map((f) => {
        const full = path.join(UPLOAD_DIR, f);
        let mtime = now;
        try { mtime = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        return { full, mtime };
      });
  } catch { /* ignore unreadable dir */ }
  const stale = new Set(files.filter((f) => now - f.mtime > UPLOAD_TTL_MS && !inUse.has(f.full)));
  for (const f of stale) {
    removeUploadFile(f.full);
    dropTokensForFile(f.full);
  }
  files = files.filter((f) => !stale.has(f)).sort((a, b) => a.mtime - b.mtime);
  while (files.length > UPLOAD_MAX_FILES) {
    let old = files.shift();
    if (inUse.has(old.full)) {
      // Protect a file an in-flight render still reads; retry from the next oldest.
      files.push(old);
      const next = files.find((f) => !inUse.has(f.full));
      if (!next) break;
      old = next;
      files.splice(files.indexOf(next), 1);
    }
    removeUploadFile(old.full);
    dropTokensForFile(old.full);
  }
}

/** Remove per-job scratch directories left behind by a killed server. A live
 * server deletes its own job dir on completion/cancel; only stale dirs are removed
 * so two servers sharing the default temp root do not delete each other's jobs. */
function sweepScratch() {
  const now = Date.now();
  const inUse = new Set();
  for (const job of renderQueue) if (job.jobDir) inUse.add(job.jobDir);
  for (const job of renderJobs.values()) if (job.jobDir) inUse.add(job.jobDir);
  let entries = [];
  try { entries = fs.readdirSync(SCRATCH_DIR, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(SCRATCH_DIR, entry.name);
    if (inUse.has(full)) continue;
    try {
      if (now - fs.statSync(full).mtimeMs > UPLOAD_TTL_MS) fs.rmSync(full, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

function uploadDirBytes() {
  let total = 0;
  try {
    for (const name of fs.readdirSync(UPLOAD_DIR)) {
      try { total += fs.statSync(path.join(UPLOAD_DIR, name)).size; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return total;
}

// Rendered images live on disk: token -> { file, size, name, mime, at }. Keeping them out of
// the process heap means a 100 MB PNG no longer sits in RSS until it is evicted.
const imageCache = new Map();
let imageCacheBytes = 0;
// Opt-in result reuse: cache key -> { token, meta, at }. The image itself lives in imageCache,
// so eviction or expiry of that token drops the reuse entry with it.
const resultCache = new Map();
const resultTokenKeys = new Map();
function dropResultForToken(token) {
  const key = resultTokenKeys.get(token);
  if (key == null) return;
  resultTokenKeys.delete(token);
  resultCache.delete(key);
}
function unlinkQuiet(file) {
  try { fs.unlinkSync(file); return true; } catch { return false; }
}
function cacheDelete(token) {
  const old = imageCache.get(token);
  if (!old) return;
  imageCacheBytes -= old.size || 0;
  imageCache.delete(token);
  dropResultForToken(token);
  if (old.file && !unlinkQuiet(old.file)) {
    // a download may still have the file open (Windows); retry once it closes
    setTimeout(() => {
      if (!unlinkQuiet(old.file)) return;
      try { fs.rmdirSync(path.dirname(old.file)); } catch { /* dir not empty */ }
    }, 60_000).unref?.();
  }
}
function cachePut(token, data) {
  cacheDelete(token);
  imageCache.set(token, data);
  imageCacheBytes += data.size || 0;
  while (imageCache.size > IMAGE_MAX) {
    const oldest = imageCache.keys().next().value;
    cacheDelete(oldest);
  }
  // Keep one oversized image so a legitimate large render can still be
  // downloaded; normal entries are evicted oldest-first.
  while (imageCacheBytes > IMAGE_MAX_BYTES && imageCache.size > 1) {
    const oldest = imageCache.keys().next().value;
    cacheDelete(oldest);
  }
}
function cacheGet(token) {
  const e = imageCache.get(token);
  if (!e) return null;
  if (Date.now() - e.at > IMAGE_TTL_MS) { cacheDelete(token); return null; }
  return e;
}
function sweepImageCache() {
  const now = Date.now();
  for (const token of imageCache.keys()) {
    const e = imageCache.get(token);
    if (e && now - e.at > IMAGE_TTL_MS) cacheDelete(token);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.psd': 'image/vnd.adobe.photoshop',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const MAP_EXTS = ['.map', '.yrm', '.mpr'];

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  try {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch { /* client already gone */ }
}

/** RFC 5987 Content-Disposition. Node throws on non-Latin-1 header values, so a
 * Chinese map name used to make /download/<token> return 500. */
function contentDisposition(name, mime) {
  const raw = String(name || 'map');
  // Keep the file's own extension (e.g. the rewritten .map/.yrm), not the MIME's: the map
  // download used to be served as "name.yrm.png".
  const match = /\.([a-z0-9]{1,5})$/i.exec(raw);
  const ext = match
    ? '.' + match[1].toLowerCase()
    : (mime === 'image/jpeg' ? '.jpg' : (mime === 'image/vnd.adobe.photoshop' ? '.psd' : '.png'));
  const base = match ? raw.slice(0, raw.length - match[0].length) : raw;
  const fallback = (base || 'map').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') + ext;
  const encoded = encodeURIComponent(base || 'map')
    .replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()) + ext;
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let done = false;
    const fail = (statusCode, message) => {
      if (done) return;
      done = true;
      req.removeAllListeners('data');
      req.resume(); // discard the rest without buffering it
      reject(httpError(statusCode, message));
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) return fail(413, 'Request body too large');
      data += c;
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        // Strip a UTF-8 BOM if present so JSON.parse doesn't choke on it.
        const raw = data.replace(/^\uFEFF/, '');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(httpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', (e) => {
      if (!done) { done = true; reject(e); }
    });
  });
}

function readRawBody(req, limit = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = () => {
      if (done) return;
      done = true;
      req.removeAllListeners('data');
      req.resume();
      reject(httpError(413, 'File too large'));
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) return fail();
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!done) { done = true; reject(e); }
    });
  });
}

function safeDisplayName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/')) || 'map.map';
  return base;
}

function buildArgs(p) {
  if (!p.uploadToken) throw httpError(400, 'Missing map file');
  const m = mapTokenGet(p.uploadToken);
  if (!m) throw httpError(410, 'Uploaded map expired or not found; upload it again');
  const infile = m.file;
  const displayName = safeDisplayName(m.name);

  const token = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const jobDir = path.join(SCRATCH_DIR, token);
  fs.mkdirSync(jobDir, { recursive: true });

  // Preview pack write-back: render from a private copy so the uploaded map (shared by other
  // jobs) is never modified in place; the modified copy becomes a second download.
  const previewPack = p.previewPack === true;
  let inputFile = infile;
  let mapOutFile = '';
  if (previewPack) {
    mapOutFile = path.join(jobDir, path.basename(infile));
    fs.copyFileSync(infile, mapOutFile);
    inputFile = mapOutFile;
  }

  const args = [CLI_JS, '--infile=' + inputFile, '--outdir=' + jobDir];
  // A stable output stem inside a per-job directory: two concurrent renders of
  // the same upload token used to write and delete each other's <token>.png.
  args.push('--outfile=render');

  // mixdir(s): server-side game copies only. Client game folders are never
  // uploaded in server mode; browser-local rendering handles those.
  for (const d of GAME_DIRS) args.push('--mixdir=' + d);
  if (MAX_SURFACE_PIXELS > 0) args.push('--max-surface-pixels=' + MAX_SURFACE_PIXELS);
  // Optional streaming overrides: auto (default) streams only maps the canvas path rejects.
  const streamBands = String(process.env.CNCMAPS_STREAM_BANDS || '').toLowerCase();
  if (streamBands === 'auto' || streamBands === 'on' || streamBands === 'off') args.push('--stream-bands=' + streamBands);
  const renderMemoryMb = clampInt(process.env.CNCMAPS_RENDER_MEMORY_MB, 0, 65536, 0);
  if (renderMemoryMb > 0) args.push('--render-memory-mb=' + renderMemoryMb);
  // Opt-in multi-core: strips are drawn on worker threads, so streamed output is required.
  const parallelWorkers = clampInt(process.env.CNCMAPS_PARALLEL_WORKERS, 1, 8, 1);
  if (parallelWorkers > 1) {
    args.push('--stream-bands=on', '--parallel-workers=' + parallelWorkers);
  }

  const fmt = p.format === 'psd' ? 'psd' : (p.format === 'jpg' ? 'jpg' : 'png');
  args.push(fmt === 'jpg' ? '--output-jpg' : (fmt === 'psd' ? '--output-psd' : '--output-png'));
  // PSD cannot be shown in a browser; the CLI writes a flattened PNG next to it.
  if (fmt === 'psd') args.push('--psd-preview');
  const pngLevel = clampInt(p.pngCompression, 1, 9, 4);
  const jpegQuality = clampInt(p.jpegQuality, 1, 100, 92);
  if (fmt === 'png') args.push('--png-compression=' + pngLevel);
  else if (fmt === 'jpg') args.push('--jpeg-quality=' + jpegQuality);

  switch (p.sizeMode) {
    case 'local': args.push('--force-localsize'); break;
    case 'full': args.push('--force-fullmap'); break;
    default: break; // auto
  }
  const previewWidth = clampInt(p.previewWidth, 0, 8192, 0);
  if (previewWidth > 0) args.push('--preview-width=' + previewWidth);
  if (p.crop && typeof p.crop === 'object') {
    const x = clampInt(p.crop.x, 0, 100, 0);
    const y = clampInt(p.crop.y, 0, 100, 0);
    const w = clampInt(p.crop.width, 1, 100, 100);
    const h = clampInt(p.crop.height, 1, 100, 100);
    args.push('--crop=' + [x, y, w, h].join(','));
  }
  if (['1:1', '4:5', '16:9', '9:16'].includes(p.aspect)) args.push('--aspect=' + p.aspect);
  switch (p.engine) {
    case 'ra2': args.push('--force-ra2'); break;
    case 'yr': args.push('--force-yr'); break;
    case 'ts': args.push('--force-ts'); break;
    case 'fs': args.push('--force-fs'); break;
    default: break; // auto
  }
  if (p.markStartPos === true) {
    const shapeFlags = {
      squared: '--start-pos-squared', circled: '--start-pos-circled',
      diamond: '--start-pos-diamond', ellipsed: '--start-pos-ellipsed',
      star: '--start-pos-star', tiled: '--start-pos-tiled',
    };
    const shape = String(p.markerShape || 'squared');
    args.push(Object.prototype.hasOwnProperty.call(shapeFlags, shape) ? shapeFlags[shape] : '--start-pos-squared');
    args.push('--mark-start-pos');
    const markerSize = clampInt(p.markerSize, 2, 6, 4);
    args.push('--start-pos-size=' + markerSize);
  }
  if (p.markOre === true) args.push('--mark-ore');
  if (p.tunnelPaths === true) args.push('--tunnels');
  if (p.tunnelPosition === true) args.push('--tunnelpos');
  if (p.markIceGrowth === true) args.push('--icegrowth');
  if (p.compressTiles === true) args.push('--cmprs-tiles');
  if (p.fixOverlays === true) args.push('--fix-overlays');
  if (p.fixupTiles === true) args.push('--fixup-tiles');
  if (p.noExpandMixes === true) args.push('--no-expand-mixes');
  if (p.ignoreLighting === true) args.push('--ignore-lighting');
  args.push('--progress'); // emit progress:N:phase lines for the UI
  const metaFile = path.join(jobDir, 'meta.json');
  args.push('--meta-json=' + metaFile);
  // Browsers cannot decode multi-hundred-megapixel PNGs, so the CLI writes a downscaled
  // copy next to the full-size image; the UI shows this instead of a black canvas.
  const previewFile = path.join(jobDir, 'preview.png');
  if (fmt !== 'psd') args.push('--preview-image=' + previewFile);
  // Map preview pack: rewrite the uploaded map with a rendered [PreviewPack] (server only).
  if (previewPack && fmt !== 'psd') args.push('--replace-preview-nomarkers');

  const ext = fmt === 'jpg' ? '.jpg' : (fmt === 'psd' ? '.psd' : '.png');
  const outFile = path.join(jobDir, 'render' + ext);
  const thumbnailWidth = fmt === 'psd' ? 0 : clampInt(p.thumbnailWidth, 0, 4096, 0);
  if (thumbnailWidth > 0) args.push('--thumbnail-width=' + thumbnailWidth);
  const thumbFile = thumbnailWidth > 0
    ? path.join(jobDir, 'render.thumb' + (fmt === 'jpg' ? '.jpg' : '.png'))
    : '';
  const friendlyBase = displayName.replace(/\.(map|yrm|mpr)$/i, '') || 'map';
  const mime = fmt === 'jpg' ? 'image/jpeg' : (fmt === 'psd' ? 'image/vnd.adobe.photoshop' : 'image/png');
  const markerShape = ['squared', 'circled', 'diamond', 'ellipsed', 'star', 'tiled'].includes(String(p.markerShape))
    ? String(p.markerShape) : 'squared';
  const settings = {
    inputFile,
    outputDir: jobDir,
    outputFile: 'render',
    mixDirs: GAME_DIRS.slice(),
    noExpandMixes: p.noExpandMixes === true,
    format: fmt,
    pngQuality: pngLevel,
    jpegQuality,
    engine: p.engine || 'auto',
    sizeMode: p.sizeMode === 'local' || p.sizeMode === 'full' ? p.sizeMode : 'auto',
    previewWidth,
    crop: p.crop && typeof p.crop === 'object' ? {
      x: clampInt(p.crop.x, 0, 100, 0),
      y: clampInt(p.crop.y, 0, 100, 0),
      width: clampInt(p.crop.width, 1, 100, 100),
      height: clampInt(p.crop.height, 1, 100, 100),
    } : null,
    aspect: ['1:1', '4:5', '16:9', '9:16'].includes(p.aspect) ? p.aspect : 'free',
    markStartPos: p.markStartPos === true,
    markerShape,
    markerSize: clampInt(p.markerSize, 2, 6, 4),
    markOre: p.markOre === true,
    tunnelPaths: p.tunnelPaths === true,
    tunnelPosition: p.tunnelPosition === true,
    markIceGrowth: p.markIceGrowth === true,
    compressTiles: p.compressTiles === true,
    fixOverlays: p.fixOverlays === true,
    fixupTiles: p.fixupTiles === true,
    ignoreLighting: p.ignoreLighting === true,
    maxSurfacePixels: MAX_SURFACE_PIXELS,
    streamBands: streamBands === 'on' || streamBands === 'off' ? streamBands : 'auto',
    renderMemoryMb,
    parallelWorkers,
    metadataFile: metaFile,
    previewFile,
    thumbnailWidth,
    previewPack,
  };
  return {
    args,
    settings,
    jobDir,
    fmt,
    outFile,
    metaFile,
    previewFile,
    thumbFile,
    mapFile: mapOutFile,
    mapName: displayName,
    previewPack,
    uploadFile: infile,
    token,
    engine: p.engine || 'auto',
    name: friendlyBase + ext,
    mime,
    url: '/image/' + token,
    downloadUrl: '/download/' + token,
    // PSD keeps a second preview file, so it always renders; everything else can be reused.
    cacheKey: RESULT_CACHE && fmt !== 'psd' && m.hash ? renderCacheKey(m.hash, settings) : '',
  };
}

/** Everything that changes the output pixels, keyed by the uploaded map's content hash. */
function renderCacheKey(mapHash, s) {
  return JSON.stringify([
    mapHash,
    s.format, s.pngQuality, s.jpegQuality,
    s.engine, s.sizeMode, s.previewWidth, s.crop, s.aspect,
    s.markStartPos, s.markerShape, s.markerSize, s.markOre,
    s.tunnelPaths, s.tunnelPosition, s.markIceGrowth,
    s.compressTiles, s.fixOverlays, s.fixupTiles, s.ignoreLighting, s.noExpandMixes,
    s.maxSurfacePixels, s.streamBands, s.renderMemoryMb, s.parallelWorkers,
    s.mixDirs, s.thumbnailWidth, s.previewPack,
  ]);
}

let activeRenderJobs = 0;
const renderQueue = [];
const renderJobs = new Map();

function sendQueuePositions() {
  for (let i = 0; i < renderQueue.length; i++) {
    const queued = renderQueue[i];
    if (!queued.finished && !queued.clientGone) queued.wnd({ type: 'queued', position: i + 1 });
  }
}

function pumpRenderQueue() {
  while (activeRenderJobs < MAX_RENDER_JOBS && renderQueue.length) {
    const next = renderQueue.shift();
    if (next.finished || next.cancelled) continue;
    activeRenderJobs++;
    next.started = true;
    try {
      next.onStart();
    } catch (e) {
      finishRenderJob(next, { type: 'error', message: String(e && e.message || e) });
    }
  }
  sendQueuePositions();
}

function cleanupJobDir(job) {
  // Successful results stay on disk so /image can stream them; the cache eviction deletes them.
  if (!job.jobDir || job.keepDir) return;
  try { fs.rmSync(job.jobDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function finishRenderJob(job, event) {
  if (job.finished) return;
  job.finished = true;
  if (job.started) activeRenderJobs = Math.max(0, activeRenderJobs - 1);
  const idx = renderQueue.indexOf(job);
  if (idx !== -1) renderQueue.splice(idx, 1);
  renderJobs.delete(job.id);
  if (job.child == null) cleanupJobDir(job);
  if (!job.clientGone) {
    try {
      if (event) job.wnd(event);
      job.res.end();
    } catch { /* client already gone */ }
  }
  pumpRenderQueue();
}

function cancelRenderJob(job) {
  if (!job || job.finished) return;
  job.cancelled = true;
  if (job.poolSlot) {
    const slot = job.poolSlot;
    job.poolSlot = null;
    slot.record = null;
    slot.expectedExit = true;
    clearTimeout(slot.timer);
    slot.timer = null;
    try { slot.worker.terminate(); } catch { /* ignore */ }
    cleanupJobDir(job);
    finishRenderJob(job, { type: 'done', ok: false, cancelled: true });
    return;
  }
  if (job.child) {
    try { job.child.kill(); } catch { /* ignore */ }
  } else {
    finishRenderJob(job, { type: 'done', ok: false, cancelled: true });
  }
}

// ---- long-lived render worker pool -------------------------------------------------------
const poolSlots = [];
let poolDisabled = false;
let poolFailures = 0;

async function finishSuccess(record) {
  const job = record.job;
  try {
    const mainStat = await fs.promises.stat(job.outFile);
    let meta = null;
    try {
      if (job.metaFile && fs.existsSync(job.metaFile)) {
        meta = JSON.parse(await fs.promises.readFile(job.metaFile, 'utf8'));
      }
    } catch { /* metadata is optional */ }
    // Keep the result on disk and serve it with a read stream instead of
    // holding the whole image in the server's heap.
    cachePut(job.token, {
      file: job.outFile, size: mainStat.size, name: job.name, mime: job.mime, at: Date.now(),
    });
    record.keepDir = true;
    // PSD writes its own flattened PNG; PNG/JPEG jobs get the engine's downscaled preview
    // (only produced for images too large for a browser to decode).
    let previewUrl = null;
    let previewToken = null;
    const previewFile = job.fmt === 'psd'
      ? job.outFile.replace(/\.psd$/i, '') + '.preview.png'
      : (job.previewFile || '');
    if (previewFile) {
      try {
        if (fs.existsSync(previewFile)) {
          const previewStat = await fs.promises.stat(previewFile);
          previewToken = job.token + 'p';
          const previewName = job.fmt === 'psd'
            ? job.name.replace(/\.psd$/i, '') + '.png'
            : job.name;
          cachePut(previewToken, {
            file: previewFile, size: previewStat.size, name: previewName, mime: 'image/png', at: Date.now(),
          });
          previewUrl = '/image/' + previewToken;
        }
      } catch { /* the preview is optional; the download still works */ }
    }
    // Optional small thumbnail and the map with a rewritten [PreviewPack].
    let thumbUrl = null;
    let thumbToken = null;
    let mapUrl = null;
    let mapToken = null;
    try {
      if (job.thumbFile && fs.existsSync(job.thumbFile)) {
        const stat = await fs.promises.stat(job.thumbFile);
        thumbToken = job.token + 't';
        const thumbName = job.name.replace(/\.(png|jpe?g)$/i, '') + '.thumb' + path.extname(job.thumbFile).toLowerCase();
        cachePut(thumbToken, {
          file: job.thumbFile, size: stat.size, name: thumbName,
          mime: path.extname(job.thumbFile).toLowerCase() === '.jpg' ? 'image/jpeg' : 'image/png',
          at: Date.now(),
        });
        thumbUrl = '/image/' + thumbToken;
      }
    } catch { /* thumbnail is optional */ }
    try {
      if (job.mapFile && fs.existsSync(job.mapFile)) {
        const stat = await fs.promises.stat(job.mapFile);
        mapToken = job.token + 'm';
        cachePut(mapToken, {
          file: job.mapFile, size: stat.size, name: job.mapName || 'map.map',
          mime: 'application/octet-stream', at: Date.now(),
        });
        mapUrl = '/download/' + mapToken;
      }
    } catch { /* the map download is optional */ }
    if (RESULT_CACHE && job.cacheKey) {
      resultCache.set(job.cacheKey, {
        token: job.token, meta, previewToken, thumbToken, mapToken, at: Date.now(),
      });
      resultTokenKeys.set(job.token, job.cacheKey);
    }
    finishRenderJob(record, {
      type: 'done', ok: true, url: job.url, downloadUrl: job.downloadUrl, name: job.name,
      previewUrl: previewUrl || undefined, meta,
      thumbUrl: thumbUrl || undefined, mapUrl: mapUrl || undefined, mapName: job.mapName,
      cached: record.cacheHit === true,
    });
  } catch (e) {
    cleanupJobDir(record);
    finishRenderJob(record, { type: 'error', message: String(e && e.message || e) });
  }
}

function slotFailed(slot, error) {
  const record = slot.record;
  slot.record = null;
  clearTimeout(slot.timer);
  slot.timer = null;
  try { slot.worker.terminate(); } catch { /* ignore */ }
  if (!record) return;
  record.poolSlot = null;
  cleanupJobDir(record);
  if (record.timedOut) {
    finishRenderJob(record, {
      type: 'done', ok: false, timedOut: true,
      message: `Render timed out after ${RENDER_TIMEOUT_MS / 1000} seconds`,
    });
  } else {
    finishRenderJob(record, { type: 'error', message: String(error && error.message || error) });
  }
}

function makePoolSlot() {
  const slot = { worker: null, record: null, timer: null, served: false, expectedExit: false };
  let worker;
  try {
    worker = new Worker(RENDER_WORKER_JS);
  } catch {
    poolDisabled = true;
    return null;
  }
  slot.worker = worker;
  worker.on('message', (msg) => {
    const record = slot.record;
    if (!msg || !record) return;
    if (msg.type === 'progress') {
      record.wnd({ type: 'progress', percent: msg.percent, phase: msg.phase });
    } else if (msg.type === 'saved') {
      record.wnd({ type: 'saved' });
    } else if (msg.type === 'log') {
      record.wnd({ type: 'log', level: msg.level, message: msg.message });
    } else if (msg.type === 'done') {
      clearTimeout(slot.timer);
      slot.timer = null;
      slot.record = null;
      slot.served = true;
      record.poolSlot = null;
      if (record.cancelled) {
        cleanupJobDir(record);
        finishRenderJob(record, { type: 'done', ok: false, cancelled: true });
      } else if (msg.ok) {
        void finishSuccess(record);
      } else {
        cleanupJobDir(record);
        finishRenderJob(record, {
          type: 'done', ok: false, code: msg.result, message: msg.message || '',
        });
      }
    }
  });
  worker.on('error', (e) => slotFailed(slot, e));
  worker.on('exit', () => {
    const i = poolSlots.indexOf(slot);
    if (i !== -1) poolSlots.splice(i, 1);
    if (slot.record) slotFailed(slot, new Error('render worker exited'));
    if (!slot.served) {
      if (!slot.expectedExit) {
        poolFailures += 1;
        if (poolFailures >= 2) poolDisabled = true;
      }
    }
    if (USE_POOL && !poolDisabled) ensurePool();
  });
  poolSlots.push(slot);
  return slot;
}

function ensurePool() {
  if (poolDisabled) return;
  while (poolSlots.length < MAX_RENDER_JOBS) {
    if (makePoolSlot() == null) return;
  }
}

function startPooled(record, job) {
  if (poolDisabled) return false;
  ensurePool();
  const slot = poolSlots.find((s) => s.record == null) ?? null;
  if (!slot) return false;
  slot.record = record;
  record.poolSlot = slot;
  slot.timer = setTimeout(() => {
    record.timedOut = true;
    slot.expectedExit = true;
    record.wnd({ type: 'log', level: 'fatal', message: `Render timed out after ${RENDER_TIMEOUT_MS / 1000}s` });
    try { slot.worker.terminate(); } catch { /* ignore */ }
  }, RENDER_TIMEOUT_MS);
  slot.timer.unref?.();
  try {
    slot.worker.postMessage({ type: 'render', job: job.settings });
  } catch (e) {
    slot.record = null;
    record.poolSlot = null;
    clearTimeout(slot.timer);
    slot.timer = null;
    return false;
  }
  return true;
}

function streamRender(req, res, params) {
  if (!params.uploadToken) {
    return sendJson(res, 400, { error: 'Missing map uploadToken' });
  }
  if (!fs.existsSync(CLI_JS)) {
    return sendJson(res, 503, { error: 'Engine is not built. Run `npm run build:all` before starting the web UI.' });
  }
  // Bound the pending queue as well as the active jobs. Without this a client
  // can hold arbitrarily many jobs (and uploaded map files) in memory.
  if (renderQueue.length >= RENDER_QUEUE_MAX) {
    return sendJson(res, 429, { error: `Render queue is full (${RENDER_QUEUE_MAX}); retry shortly` });
  }
  let job;
  try {
    job = buildArgs(params);
  } catch (e) {
    return sendJson(res, e.statusCode || 400, { error: String(e && e.message || e) });
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });

  const record = {
    id: job.token,
    job,
    jobDir: job.jobDir,
    uploadFile: job.uploadFile,
    res,
    started: false,
    finished: false,
    cancelled: false,
    clientGone: false,
    child: null,
    poolSlot: null,
    onStart: start,
    wnd(obj) {
      if (this.clientGone || res.writableEnded) return;
      try { res.write(JSON.stringify(obj) + '\n'); } catch { /* ignore */ }
    },
  };
  renderJobs.set(record.id, record);
  record.wnd({ type: 'job', id: record.id });

  // 'close' on IncomingMessage fires when the request is complete, not when the
  // client disconnects (verified on Node 22). The response close event is the
  // one that means "tab closed / network dropped"; the old listener left the
  // child rendering and a job slot occupied after a tab was closed.
  res.on('close', () => {
    if (record.finished || res.writableEnded) return;
    record.clientGone = true;
    cancelRenderJob(record);
  });

  renderQueue.push(record);
  sendQueuePositions();
  pumpRenderQueue();

  function start() {
    if (record.cancelled) {
      finishRenderJob(record, { type: 'done', ok: false, cancelled: true });
      return;
    }
    record.wnd({ type: 'start', url: job.url, name: job.name, engine: job.engine });
    if (RESULT_CACHE && job.cacheKey && serveFromResultCache(record)) return;
    if (USE_POOL) {
      try {
        if (startPooled(record, job)) return;
      } catch { /* fall back to a child process below */ }
    }
    let child;
    try {
      child = spawn(process.execPath, job.args, { cwd: ROOT });
    } catch (e) {
      finishRenderJob(record, { type: 'error', message: String(e && e.message || e) });
      return;
    }
    record.child = child;
    let outBuf = '';
    const timeout = setTimeout(() => {
      record.timedOut = true;
      record.wnd({ type: 'log', level: 'fatal', message: `Render timed out after ${RENDER_TIMEOUT_MS / 1000}s` });
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, RENDER_TIMEOUT_MS);
    timeout.unref?.();

    child.stdout.on('data', (d) => {
      outBuf += d.toString('utf8');
      let nl;
      while ((nl = outBuf.indexOf('\n')) !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        const m = /^progress:(\d+):(.+)$/.exec(line);
        if (m) record.wnd({ type: 'progress', percent: Number(m[1]), phase: m[2] });
        else if (/^.*\[INFO\] Saved /.test(line)) record.wnd({ type: 'saved' });
        else if (/\[FATAL\]/.test(line)) record.wnd({ type: 'log', level: 'fatal', message: line.replace(/^\d+\s*/, '') });
      }
    });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      if (/\[FATAL\]/.test(s)) record.wnd({ type: 'log', level: 'fatal', message: s.trim() });
    });

    child.on('error', (e) => {
      clearTimeout(timeout);
      record.child = null;
      finishRenderJob(record, { type: 'error', message: String(e.message || e) });
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      record.child = null;
      void finishChild(code);
    });

    async function finishChild(code) {
      if (record.cancelled) {
        cleanupJobDir(record);
        finishRenderJob(record, { type: 'done', ok: false, cancelled: true });
        return;
      }
      const ok = code === 0 && fs.existsSync(job.outFile);
      if (ok) {
        await finishSuccess(record);
      } else {
        cleanupJobDir(record);
        finishRenderJob(record, {
          type: 'done', ok: false, code, timedOut: Boolean(record.timedOut),
          message: record.timedOut ? `Render timed out after ${RENDER_TIMEOUT_MS / 1000} seconds` : '',
        });
      }
    }
  }
}

/** Copies a previously rendered image into this job's own token so the response keeps its own
 * cache entry and lifetime. Returns true when the job was served. */
function serveFromResultCache(record) {
  const job = record.job;
  const entry = resultCache.get(job.cacheKey);
  if (entry == null) return false;
  const image = cacheGet(entry.token);
  if (image == null) {
    resultCache.delete(job.cacheKey);
    return false;
  }
  try {
    fs.copyFileSync(image.file, job.outFile);
    if (job.metaFile && entry.meta != null) {
      fs.writeFileSync(job.metaFile, JSON.stringify(entry.meta));
    }
    if (entry.previewToken && job.previewFile) {
      const preview = cacheGet(entry.previewToken);
      if (preview) fs.copyFileSync(preview.file, job.previewFile);
    }
    if (entry.thumbToken && job.thumbFile) {
      const thumb = cacheGet(entry.thumbToken);
      if (thumb) fs.copyFileSync(thumb.file, job.thumbFile);
    }
    if (entry.mapToken && job.mapFile) {
      const map = cacheGet(entry.mapToken);
      if (map) fs.copyFileSync(map.file, job.mapFile);
    }
  } catch {
    try { fs.unlinkSync(job.outFile); } catch { /* ignore */ }
    return false;
  }
  record.cacheHit = true;
  record.wnd({ type: 'log', level: 1, message: 'served from render cache' });
  void finishSuccess(record);
  return true;
}

function hostNameOf(host) {
  return String(host || '')
    .toLowerCase()
    .replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
    .replace(/:\d+$/, '');
}

/** Blocks DNS-rebinding and cross-site POSTs to the local server. Requests without
 * an Origin (curl, same-origin GET) are allowed as long as the Host is loopback. */
function isTrustedRequest(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(hostNameOf(host))) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      return u.host.toLowerCase() === host && ['127.0.0.1', 'localhost', '::1'].includes(hostNameOf(u.hostname));
    } catch {
      return false;
    }
  }
  return true;
}

function serveStatic(req, res, urlPath) {
  let safe;
  try {
    safe = path.normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, '');
    if (safe.includes('\0')) throw new Error('NUL in path');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad path');
  }
  let file = path.join(STATIC_DIR, safe);
  if (!file.startsWith(STATIC_DIR + path.sep) && file !== STATIC_DIR) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
    file = path.join(file, 'index.html');
  }
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad request URL');
  }
  try {
    if (!isTrustedRequest(req)) return sendJson(res, 403, { error: 'Forbidden origin' });

    if (req.method === 'GET' && url.pathname === '/api/health') {
      let validDirs = 0;
      let mixFiles = 0;
      for (const dir of GAME_DIRS) {
        try {
          const mixes = fs.readdirSync(dir).filter((f) => /\.(mix|mmx|yro)$/i.test(f)).length;
          if (mixes > 0) {
            validDirs++;
            mixFiles += mixes;
          }
        } catch { /* ignore unreadable dirs */ }
      }
      return sendJson(res, 200, {
        ok: true,
        gameDirs: GAME_DIRS.length,
        gameDirsValid: validDirs,
        mixFiles,
        maxRenderJobs: MAX_RENDER_JOBS,
        maxSurfacePixels: MAX_SURFACE_PIXELS,
        maxQueuedRenders: RENDER_QUEUE_MAX,
        uploadBytes: uploadDirBytes(),
        maxUploadBytes: UPLOAD_MAX_TOTAL_BYTES,
        imageCacheBytes,
        imageCacheFiles: imageCache.size,
        maxImageCacheBytes: IMAGE_MAX_BYTES,
        renderPool: poolDisabled ? 0 : poolSlots.length,
        renderPoolIdle: poolSlots.filter((slot) => slot.record == null).length,
        activeRenderJobs,
        queuedRenders: renderQueue.length,
        renderCache: RESULT_CACHE,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      let fn = 'map.map';
      const header = req.headers['x-filename'];
      if (header) {
        try { fn = safeDisplayName(decodeURIComponent(header)); }
        catch { return sendJson(res, 400, { error: 'Invalid X-Filename header' }); }
      }
      const ext = path.extname(fn).toLowerCase();
      if (!MAP_EXTS.includes(ext)) return sendJson(res, 400, { error: '仅支持 .map / .yrm / .mpr 文件' });
      const buf = await readRawBody(req);
      if (!buf.length) return sendJson(res, 400, { error: '空文件' });
      sweepUploads();
      if (uploadDirBytes() + buf.length > UPLOAD_MAX_TOTAL_BYTES) {
        return sendJson(res, 413, { error: 'Upload storage limit reached; wait for old uploads to expire or clear them' });
      }
      const token = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
      const file = path.join(UPLOAD_DIR, token + ext);
      fs.writeFileSync(file, buf);
      const uploadedAt = Date.now();
      mapTokenPut(token, {
        file,
        name: fn,
        at: uploadedAt,
        hash: RESULT_CACHE ? createHash('sha256').update(buf).digest('hex') : '',
      });
      sweepUploads();
      return sendJson(res, 200, {
        token,
        name: fn,
        size: buf.length,
        uploadedAt,
        expiresAt: uploadedAt + UPLOAD_TTL_MS,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/render') {
      const body = await readBody(req);
      return streamRender(req, res, body);
    }
    if (req.method === 'POST' && url.pathname === '/api/render/cancel') {
      const body = await readBody(req);
      const job = renderJobs.get(String(body.id || ''));
      if (job) cancelRenderJob(job);
      return sendJson(res, 200, { ok: !!job });
    }
    if (req.method === 'GET' && (url.pathname.startsWith('/image/') || url.pathname.startsWith('/download/'))) {
      let token;
      try { token = decodeURIComponent(url.pathname.split('/').pop() || ''); }
      catch { return sendJson(res, 400, { error: 'Invalid image token' }); }
      const e = cacheGet(token);
      if (!e) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Image expired or not found'); }
      let size = e.size;
      try { size = fs.statSync(e.file).size; } catch {
        cacheDelete(token);
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Image expired or not found');
      }
      const headers = {
        'Content-Type': e.mime,
        'Content-Length': size,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      };
      if (url.pathname.startsWith('/download/')) {
        headers['Content-Disposition'] = contentDisposition(e.name, e.mime);
      }
      res.writeHead(200, headers);
      const stream = fs.createReadStream(e.file);
      stream.on('error', () => { try { res.destroy(); } catch { /* client gone */ } });
      return stream.pipe(res);
    }
    if (req.method === 'GET') return serveStatic(req, res, url.pathname);
    res.writeHead(405); res.end('Method not allowed');
  } catch (e) {
    const code = e && e.statusCode ? e.statusCode : 500;
    if (!res.headersSent) sendJson(res, code, { error: String(e && e.message || e) });
    else try { res.end(); } catch { /* client gone */ }
  }
});

// Large .mix uploads can take a while on slow links.
server.requestTimeout = 30 * 60 * 1000;
server.headersTimeout = 60 * 1000;

sweepUploads();
sweepScratch();
setInterval(() => { sweepUploads(); sweepImageCache(); sweepScratch(); }, 10 * 60 * 1000).unref();

function shutdown(signal) {
  for (const job of [...renderQueue, ...renderJobs.values()]) {
    if (job.child) try { job.child.kill('SIGKILL'); } catch { /* ignore */ }
    cleanupJobDir(job);
  }
  for (const slot of poolSlots) {
    slot.expectedExit = true;
    try { void slot.worker.terminate(); } catch { /* ignore */ }
  }
  console.log(`\n  ${signal}: stopping web UI`);
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

server.on('error', (e) => {
  console.error(`Failed to start web UI: ${e.message}`);
  process.exitCode = 1;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    `\n  CNCMaps TS Web UI running at http://127.0.0.1:${PORT}\n` +
    `  Scratch dir: ${SCRATCH_DIR}\n` +
    `  Upload dir: ${UPLOAD_DIR} (max ${UPLOAD_MAX_FILES} files, ${UPLOAD_TTL_MS / 60000} min TTL, ${UPLOAD_MAX_TOTAL_BYTES / 1024 / 1024} MB total)\n` +
    `  Max render surface: ${MAX_SURFACE_PIXELS} pixels; queue max ${RENDER_QUEUE_MAX}\n` +
    `  Render timeout: ${RENDER_TIMEOUT_MS / 60000} min\n` +
    `  Rendered images stay on disk in the scratch dir (cache ${IMAGE_MAX} items / ${IMAGE_MAX_BYTES / 1024 / 1024} MB, streamed to clients).\n`,
    USE_POOL
      ? `  Render pool: ${MAX_RENDER_JOBS} long-lived worker(s) reuse parsed game archives (CNCMAPS_WEB_POOL=0 disables).\n`
      : '  Render pool: disabled; one child process per render.\n',
  );
});
