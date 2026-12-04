/* FileFixer cache engine: finds Premiere's cached import failures. No Premiere/UXP code here,
   so it runs in Node tests too. The file system is passed in.

   What we know (Jacob's PC, Premiere 26, 2026-11-23):
   - When Premiere opens a media file it writes an importer record "<name>-<GUID>.ims" (JSON) to
     Media Cache Files, in the default location (%AppData%\Adobe\Common\Media Cache Files on
     Windows) even when the media cache is set to another folder. <name> is the file name
     without its extension.
   - A failed open is saved as a tiny record with no media info, only a non-zero mOpenResult
     (seen: -1610153882 = 0xA0070066). Premiere reuses it on every later open and reports
     "The importer reported a generic error" without trying the file again.
   - The record is tied to the file's location (and date/size): a renamed folder gets a new
     record and links; moving the file back hits the old failure again.
   - Moving the failure record out of the folder, then relinking to the same path, fixes the
     clip with Premiere still open (tested on 261_stem1_joyful-hearts_0186.wav).
   - A custom Media Cache folder is saved in the Windows registry
     (HKCU\Software\Adobe\Common <ver>\Media Cache\FolderPath), not in Premiere's prefs file,
     so a panel can't find it; the user adds it by hand. */
'use strict';

const GUID_RE = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.ims$/i;

function fileName(p) { return String(p || '').split(/[\\/]+/).filter(Boolean).pop() || ''; }

// "C:\x\qr-code-alt.png" -> "qr-code-alt"; a name without an extension stays as it is.
function imsPrefix(mediaPath) {
  const n = fileName(mediaPath);
  const dot = n.lastIndexOf('.');
  return dot > 0 ? n.slice(0, dot) : n;
}

// "qr-code-alt-6479e760-c39f-ea67-ea9e-3f2e00000137.ims" -> "qr-code-alt"; null if not a record.
function imsOwner(entryName) {
  const s = String(entryName || '');
  const m = GUID_RE.exec(s);
  return m ? s.slice(0, m.index) : null;
}

// A record is a failure when its JSON parses and mOpenResult is a non-zero number.
// Damaged (unparseable) records are left alone: Jacob's tests showed Premiere rebuilds those.
function parseIms(text) {
  let d;
  try { d = JSON.parse(String(text)); } catch (e) { return { readable: false, failed: false }; }
  if (!d || typeof d !== 'object') return { readable: false, failed: false };
  const openResult = typeof d.mOpenResult === 'number' ? d.mOpenResult : null;
  const title = Array.isArray(d.mInstances) && d.mInstances[0] && d.mInstances[0].mTitle || '';
  return { readable: true, failed: openResult !== null && openResult !== 0, openResult, title };
}

function hex32(n) { return '0x' + ((Number(n) >>> 0).toString(16).toUpperCase().padStart(8, '0')); }

function joinDir(dir, name) {
  const d = String(dir || '');
  const sep = d.indexOf('\\') !== -1 || /^[A-Za-z]:/.test(d) ? '\\' : '/';
  return d.replace(/[\\/]+$/, '') + sep + name;
}

// Lists each cache folder once and groups its .ims records by owner name (lower case).
// dirs: [path]. fs: { readdir(path) -> names }. Returns { index: Map(lcOwner -> [{dir, name, path}]),
// read: [{dir, count}], errors: [{dir, error}] }.
async function indexCacheDirs(dirs, fs) {
  const index = new Map();
  const read = [];
  const errors = [];
  const seen = new Set();
  for (const dir of dirs) {
    const key = String(dir).toLowerCase().replace(/[\\/]+$/, '');
    if (!dir || seen.has(key)) continue;
    seen.add(key);
    let names;
    try { names = await fs.readdir(dir); } catch (e) { errors.push({ dir, error: String(e && e.message || e) }); continue; }
    let count = 0;
    for (const raw of names) {
      const name = String(raw);
      const owner = imsOwner(name);
      if (owner === null) continue;
      count++;
      const k = owner.toLowerCase();
      if (!index.has(k)) index.set(k, []);
      index.get(k).push({ dir, name, path: joinDir(dir, name) });
    }
    read.push({ dir, count });
  }
  return { index, read, errors };
}

// For each clip { id, path }, the failure records Premiere keeps for its file name.
// fs: { readFile(path) -> text }. Records with the same name from other folders are included:
// the record doesn't store its folder, and removing a stale failure is harmless (Premiere
// simply opens that file again next time).
async function findFailures(clips, index, fs) {
  const out = [];
  const cache = new Map();
  for (const c of clips) {
    const recs = index.get(imsPrefix(c.path).toLowerCase()) || [];
    const failures = [];
    let good = 0;
    let unreadable = 0;
    for (const r of recs) {
      let info = cache.get(r.path);
      if (!info) {
        try { info = parseIms(await fs.readFile(r.path)); } catch (e) { info = { readable: false, failed: false, error: String(e && e.message || e) }; }
        cache.set(r.path, info);
      }
      if (info.failed) failures.push(Object.assign({}, r, { openResult: info.openResult }));
      else if (info.readable) good++;
      else unreadable++;
    }
    out.push({ id: c.id, path: c.path, records: recs.length, good, unreadable, failures });
  }
  return out;
}

// Default Media Cache Files folder for this computer, from the home folder.
function defaultCacheFilesDir(home, mac) {
  if (!home) return '';
  return mac ? joinDir(home, 'Library/Application Support/Adobe/Common/Media Cache Files')
    : joinDir(home, 'AppData\\Roaming\\Adobe\\Common\\Media Cache Files');
}

// The Roaming AppData folder from any path inside it (e.g. UXP's plugin data folder).
function roamingFromPath(p) {
  const m = /^(.*?[\\/]AppData[\\/]Roaming)(?:[\\/]|$)/i.exec(String(p || ''));
  return m ? m[1] : '';
}

// A cache folder setting may name the parent ("D:\Cache") or the folder itself.
function cacheFilesDirFor(folder) {
  const f = String(folder || '').replace(/[\\/]+$/, '');
  if (/[\\/]Media Cache Files$/i.test(f)) return f;
  if (/[\\/]Media Cache$/i.test(f)) return f.replace(/Media Cache$/i, 'Media Cache Files');
  return joinDir(f, 'Media Cache Files');
}

const api = { imsPrefix, imsOwner, parseIms, hex32, joinDir, indexCacheDirs, findFailures,
  defaultCacheFilesDir, roamingFromPath, cacheFilesDirFor };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.CacheEngine = api;
