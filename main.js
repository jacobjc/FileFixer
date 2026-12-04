/* FileFixer: UXP panel for Premiere Pro. */
'use strict';

const ppro = require('premierepro');
const uxp = require('uxp');
const nodeFs = require('fs');
// relink-engine.js is loaded by a <script> tag before this file.
const Engine = globalThis.RelinkEngine;
// cache-engine.js too: finds Premiere's cached import failures (Generic Import Error tab).
const Cache = globalThis.CacheEngine;

// ---------------------------------------------------------------- settings

const SETTINGS_KEY = 'fileFixer.settings.v1';
const settings = Object.assign({
  roots: [],
  allowUniqueNameOnly: true,
  overrideCompat: false,
  rememberMappings: true,
  compactReport: false,
  intelligentSearch: true,
  autoFixGeneric: true,   // Offline Media: fix Generic Import Errors during Scan & Link Media
  cacheRoots: [],         // extra Media Cache Files folders added by hand (Generic Import Error tab)
  dupMergeBins: true,     // Duplicate Media: combine bins with the same name at the same level
  dupRemoveEmpty: true,   // Duplicate Media: remove bins left empty by the merge
  dupNoteBins: true,      // Duplicate Media: leave a note bin where duplicates were taken out
  dupRule: 'usage',       // Duplicate Media: which copy is kept by default (DupEngine.RULES)
}, readJson(SETTINGS_KEY));
if (!Array.isArray(settings.cacheRoots)) settings.cacheRoots = [];
delete settings.mappings; // v0.1 kept one computer-wide list; mappings are per project now.

function readJson(k) { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch (e) { return {}; } }
// Speed-test settings from v0.4.6–v0.5.21 (refresh before relink, relinks at once) are gone:
// Jacob's runs showed no difference (442 clips, 157–169 s either way).
delete settings.sameRefresh; delete settings.parallel; delete settings.refreshFirst; delete settings.refreshOptV048;
// Intelligent Search sits in the search-root list as this placeholder, so it can be ordered
// among the roots. It is added once at the top and can't be removed, only switched off.
const INTEL = '*intelligent-search*';
if (!settings.roots.includes(INTEL)) settings.roots.unshift(INTEL);
function save() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { log('Could not save settings: ' + e); } }

// ---------------------------------------------------------------- per-project mappings
// Learned mappings belong to one .prproj. The project's path changes when it moves between
// computers or Dropbox accounts, so a project is matched by its GUID first, then its full
// path, then its file name (only when exactly one stored project has that name).

const PROJECT_KEY = 'fileFixer.projectMappings.v1';
const MAX_PROJECTS = 200;

function readProjects() {
  try { const v = JSON.parse(localStorage.getItem(PROJECT_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
function writeProjects(list) {
  try { localStorage.setItem(PROJECT_KEY, JSON.stringify(list.slice(0, MAX_PROJECTS))); } catch (e) { log('Could not save mappings: ' + e); }
}

function guidString(g) {
  if (!g) return '';
  try { const s = typeof g === 'string' ? g : g.toString(); return s && s !== '[object Object]' ? s : ''; } catch (e) { return ''; }
}

async function currentProjectInfo() {
  let project = null;
  try { project = await ppro.Project.getActiveProject(); } catch (e) { /* none */ }
  if (!project) return null;
  const path = String(project.path || '');
  const fileName = path ? path.split(/[\\/]/).pop() : String(project.name || '');
  return { guid: guidString(project.guid), path, fileName, name: String(project.name || fileName) };
}

function findProjectIndex(list, info) {
  if (!info) return -1;
  const lc = (x) => String(x || '').toLowerCase();
  let i = info.guid ? list.findIndex((r) => r.guid && r.guid === info.guid) : -1;
  if (i < 0 && info.path) i = list.findIndex((r) => lc(r.path) === lc(info.path));
  if (i < 0 && info.fileName) {
    const same = list.map((r, j) => [r, j]).filter(([r]) => lc(r.fileName) === lc(info.fileName));
    if (same.length === 1) i = same[0][1];
  }
  return i;
}

function projectMappings(info) {
  const list = readProjects();
  const i = findProjectIndex(list, info);
  return i < 0 ? [] : (list[i].mappings || []);
}

function saveProjectMappings(info, newMappings, replace) {
  if (!info) return 0;
  const list = readProjects();
  const i = findProjectIndex(list, info);
  const old = i < 0 ? [] : (list[i].mappings || []);
  const merged = [];
  (replace ? newMappings : newMappings.concat(old)).forEach((m) => Engine.addMapping(merged, m));
  if (i >= 0) list.splice(i, 1);
  if (merged.length) {
    // Most recently used project first; refresh guid/path so the next lookup is exact.
    list.unshift({ guid: info.guid, path: info.path, fileName: info.fileName, name: info.name,
                   updated: new Date().toISOString(), mappings: merged.slice(0, 100) });
  }
  writeProjects(list);
  return merged.length;
}

// ---------------------------------------------------------------- file system adapter
// UXP's fs accepts some paths as plain "C:\\x" and others only as "file:/C:/x"
// (same fallback REDFlipper uses). Whichever form worked last is tried first.

const asUrl = (p) => 'file:/' + p.replace(/\\/g, '/').replace(/^\/+/, '');
let urlFirst = false;

async function withPath(p, fn) {
  const forms = urlFirst ? [asUrl(p), p] : [p, asUrl(p)];
  let lastErr;
  for (let i = 0; i < forms.length; i++) {
    try {
      const r = await fn(forms[i]);
      if (i === 1) urlFirst = !urlFirst;
      return r;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}


function isDirStat(st) {
  if (!st) return false;
  if (typeof st.isDirectory === 'function') return st.isDirectory();
  return !!st.isDirectory;
}

const fsAdapter = {
  exists: async (p) => { try { await withPath(p, (x) => nodeFs.lstat(x)); return true; } catch (e) { return false; } },
  readdir: async (p) => withPath(p, (x) => nodeFs.readdir(x)),
  isDir: async (p) => { try { return isDirStat(await withPath(p, (x) => nodeFs.lstat(x))); } catch (e) { return false; } },
};

// ---------------------------------------------------------------- Premiere

// all = true also returns clips that are online (offline: false), for Intelligent Search.
async function collectOfflineClips(onProgress, all) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error('No project is open.');
  const root = await project.getRootItem();
  const out = [];
  let seen = 0;

  async function walk(folder) {
    let items = [];
    try { items = await folder.getItems(); } catch (e) { return; }
    for (const item of items) {
      seen++;
      if (onProgress && seen % 100 === 0) onProgress(seen);
      let clip = null;
      let folderItem = null;
      try { clip = ppro.ClipProjectItem.cast(item); } catch (e) { /* not a clip */ }
      let path = '';
      if (clip) { try { path = await clip.getMediaFilePath(); } catch (e) { path = ''; } }
      if (clip && path) {
        let seq = false;
        try { seq = await clip.isSequence(); } catch (e) { /* ignore */ }
        if (seq) continue;
        let offline = false;
        try { offline = await clip.isOffline(); } catch (e) { continue; }
        if (offline || all) out.push({ id: out.length, name: item.name, oldPath: path, clip, offline });
        continue;
      }
      try { folderItem = ppro.FolderItem.cast(item); } catch (e) { /* not a bin */ }
      if (folderItem) await walk(folderItem);
      else if (clip) {
        // A clip with no stored path. Only report it if it is offline.
        let offline = false;
        try { offline = await clip.isOffline(); } catch (e) { /* ignore */ }
        if (offline) out.push({ id: out.length, name: item.name, oldPath: '', clip });
      }
    }
  }
  await walk(root);
  return out;
}

// One relink = one changeMediaFilePath call. canChangeMediaPath is only asked after a
// failure (to explain it), and isOffline only for files reconnected at their old path.
// After Effects comps imported via Dynamic Link point at the .aep. Saving the .aep in AE can
// set them offline; Premiere's Link Media reconnects them, but a plain changeMediaFilePath
// does not (v0.7.2, Jacob 2026-11-24). Try, in order, and stop at the first that leaves the
// clip online: refreshMedia (re-asks Dynamic Link), changeMediaFilePath, the same with the
// compatibility check skipped. Every attempt is logged so a run shows which one works.
const AE_PROJECT = /\.aepx?$/i;
function isAeProject(p) { return AE_PROJECT.test(String(p || '')); }

async function relinkAeComp(c, newPath) {
  const tried = [];
  const online = async () => { try { return !(await c.clip.isOffline()); } catch (e) { return false; } };
  const attempt = async (label, fn) => {
    let r;
    try { r = await fn(); } catch (e) { tried.push(`${label}: error ${e && e.message || e}`); return false; }
    const on = await online();
    tried.push(`${label}: ${r ? 'accepted' : 'refused'}, ${on ? 'online' : 'still offline'}`);
    return on;
  };
  const done = (method) => {
    log(`After Effects comp ${c.name}: ${tried.join(' · ')}`);
    return { error: null, method };
  };
  const samePath = String(newPath).toLowerCase() === String(c.oldPath || '').toLowerCase();
  if (samePath && await attempt('refresh', () => c.clip.refreshMedia())) return done('AE comp, refresh');
  if (await attempt('relink', () => c.clip.changeMediaFilePath(newPath, false))) return done('AE comp, relink');
  if (await attempt('relink, check skipped', () => c.clip.changeMediaFilePath(newPath, true))) return done('AE comp, relink, check skipped');
  if (!samePath && await attempt('refresh', () => c.clip.refreshMedia())) return done('AE comp, refresh');
  let can = null;
  try { can = await c.clip.canChangeMediaPath(); } catch (e) { /* unknown */ }
  log(`After Effects comp ${c.name}: ${tried.join(' · ')} · can change path: ${can == null ? 'unknown' : can}`);
  return { method: 'AE comp', aeComp: true, error: 'After Effects comp (Dynamic Link): Premiere would not reconnect it from the panel. Use Premiere\'s Link Media for this one, and send the log line above so FileFixer can learn from it.' };
}

async function relinkClip(c, newPath) {
  if (isAeProject(newPath) || isAeProject(c.oldPath)) return relinkAeComp(c, newPath);
  const samePath = String(newPath).toLowerCase() === String(c.oldPath || '').toLowerCase();
  const method = settings.overrideCompat ? 'relink, check skipped' : 'relink';
  let ok = false;
  try {
    ok = await c.clip.changeMediaFilePath(newPath, !!settings.overrideCompat);
  } catch (e) {
    return { error: 'Error: ' + (e && e.message || e), threw: true, method };
  }
  if (!ok) {
    let can = true;
    try { can = await c.clip.canChangeMediaPath(); } catch (e) { /* unknown */ }
    if (!can) return { error: 'Premiere says this clip\'s media path cannot be changed', method };
    return { method, error: samePath
      ? (settings.autoFixGeneric ? 'The file is still at its original path, but Premiere would not reconnect it.'
        : 'The file is still at its original path, but Premiere would not reconnect it. This is usually a Generic Import Error: use the Generic Import Error tab, or turn on "Automatically fix Generic Import Errors" in Advanced Options.')
      : 'Premiere refused the new file (try "Skip compatibility check" if it is the right file)' };
  }
  if (samePath) {
    let still = false;
    try { still = await c.clip.isOffline(); } catch (e) { /* can't tell */ }
    if (still) return { method, error: 'The file is still at its original path, and Premiere accepted it but still shows the clip offline. If it stays offline after reopening the project, clear the media cache.' };
  }
  return { error: null, method };
}

// ---------------------------------------------------------------- UI

const $ = (id) => document.getElementById(id);
let busy = false;
let stopRequested = false;
let lastScan = null;
let lastReport = null;

// Each tab has its own status line, progress bar and log. A run writes to the tab that started it.
const OFFLINE_UI = { log: 'log', status: 'status', wrap: 'progressWrap', bar: 'progressBar' };
const GENERIC_UI = { log: 'gLog', status: 'gStatus', wrap: 'gProgressWrap', bar: 'gProgressBar' };
let ui = OFFLINE_UI;

function log(msg) {
  const el = $(ui.log);
  if (!el) return;
  const t = new Date().toTimeString().slice(0, 8);
  el.textContent += `[${t}] ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}
function status(msg) { $(ui.status).textContent = msg; }

// Progress bar: pass 0..1 to show it, null to hide it, done=true turns it green.
// Scan & Link Media fills it in three parts: reading the project (0-5%), matching and
// searching (5-50%, by how many clips have been matched) and relinking (50-100%).
let progressShown = -1;
function progress(frac, done) {
  const wrap = $(ui.wrap);
  const bar = $(ui.bar);
  if (frac == null) { wrap.classList.add('hidden'); progressShown = -1; return; }
  const pct = Math.max(0, Math.min(100, Math.round(frac * 1000) / 10));
  wrap.classList.remove('hidden');
  bar.classList.toggle('done', !!done);
  if (pct !== progressShown) { bar.style.width = pct + '%'; progressShown = pct; }
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function setBusy(b) {
  busy = b;
  $('scan').disabled = b;
  $('relinkAll').disabled = b;
  $('gScan').disabled = b;
  $('gFix').disabled = b;
  $('stop').disabled = !b || ui !== OFFLINE_UI;
  $('gStop').disabled = !b || ui !== GENERIC_UI;
  $('dScan').disabled = b;
  $('dMerge').disabled = b;
  $('dProbe').disabled = b;
  $('dStop').disabled = !b || ui !== DUP_UI;
  stopRequested = false;
}

async function renderRoots() {
  const el = $('roots');
  el.innerHTML = '';
  settings.roots.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'root';
    const mk = (label, fn, disabled, title) => {
      const b = document.createElement('span');
      b.className = 'icon' + (disabled ? ' off' : '');
      b.textContent = label; b.title = title;
      if (!disabled) b.addEventListener('click', fn);
      row.appendChild(b);
    };
    if (r === INTEL) {
      row.classList.add('intel');
      row.innerHTML = '<input type="checkbox" class="box" id="optIntel"><span class="path"><span class="optText" id="optIntelText">Intelligent Search</span> <span class="dim" id="intelNote">· other drives only, never the system drive</span></span>';
      detectMac().then((mac) => { const n = $('intelNote'); if (n) n.textContent = mac ? '· other drives only, never the startup disk' : '· other drives only, never C:'; });
    } else {
      row.innerHTML = `<span class="path">${esc(r)}</span>`;
    }
    mk('↑', () => moveRoot(i, -1), i === 0, 'Search earlier');
    mk('↓', () => moveRoot(i, 1), i === settings.roots.length - 1, 'Search later');
    if (r === INTEL) mk('↻', () => detectIntel('button'), !settings.intelligentSearch, 'Check attached drives again');
    else mk('✕', () => { settings.roots.splice(i, 1); save(); renderRoots(); }, false, 'Remove');
    // Each root is one framed item; Intelligent Search's matched drives nest inside its item.
    const item = document.createElement('div');
    item.className = 'rootItem';
    item.appendChild(row);
    el.appendChild(item);
    if (r === INTEL && settings.intelligentSearch) {
      const sub = document.createElement('div');
      sub.id = 'intelSub';
      sub.className = 'intelSub';
      item.appendChild(sub);
      renderIntelSub();
    }
  });
  wireIntelBox();
  // Mark roots that are not reachable right now (unplugged drive).
  const rows = el.querySelectorAll('.root');
  for (let i = 0; i < settings.roots.length; i++) {
    if (settings.roots[i] === INTEL) continue;
    if (!(await fsAdapter.exists(settings.roots[i])) && rows[i]) {
      rows[i].classList.add('missing');
      rows[i].title = 'Not reachable right now. It will be skipped.';
    }
  }
}

function wireIntelBox() {
  const box = $('optIntel');
  if (!box) return;
  box.checked = !!settings.intelligentSearch;
  const apply = () => {
    if (settings.intelligentSearch === !!box.checked) return;
    settings.intelligentSearch = !!box.checked; save(); renderRoots();
    if (settings.intelligentSearch) detectIntel('switched on');
  };
  box.addEventListener('change', apply);
  box.addEventListener('click', () => setTimeout(apply, 0));
  $('optIntelText').addEventListener('click', () => { box.checked = !box.checked; apply(); });
}

// ---------------------------------------------------------------- Intelligent Search
// Finds attached drives worth searching without adding them as roots:
//  - name match: a drive whose name shares a word with the .prproj name (numbers ignored).
//    Mac: the volume name and its top-level folder names. Windows: UXP can't read drive
//    labels, so only the drive's top-level folder names.
//  - quick probe: for each drive the offline clips used to live on, one missing clip's path
//    is checked on every attached drive (same path, other drive).
// Checked once when the panel opens and again only with ↻ (Jacob: the list must be settled
// before a run). Scan & Link Media uses the list as shown.
// Probe-found drives are always used for drive-swap guesses; the system drive is never crawled.

let isMac = null;
async function detectMac() {
  if (isMac !== null) return isMac;
  try { isMac = require('os').platform() === 'darwin'; } catch (e) { isMac = await fsAdapter.exists('/Volumes'); }
  return isMac;
}

// Folder names at the top of a drive (hidden and system ones left out).
async function topFolders(root) {
  try {
    const entries = await fsAdapter.readdir(root);
    return entries.map(String).filter((n) => !/^[$.]/.test(n) && !Engine.looksLikeFile(n)
      && !/^system volume information$/i.test(n)).slice(0, 300);
  } catch (e) { return []; }
}

// Folder names one and two levels down (hidden, system and file entries left out).
async function folderNames(root) {
  const top = await topFolders(root);
  const out = top.slice();
  for (const t of top.slice(0, 40)) {
    if (out.length >= 400) break;
    const sub = await topFolders(Engine.parsePath(root).sep === '/' ? root + '/' + t : root + t);
    for (const n of sub) out.push(n);
  }
  return out.slice(0, 400);
}

// Windows drive label, if UXP will tell us. The fs module can't; the storage API's entry
// name for a drive root is tried in case it carries the label. Returns '' when unknown.
async function windowsLabel(letter) {
  try {
    const lfs = uxp.storage && uxp.storage.localFileSystem;
    if (!lfs || !lfs.getEntryWithUrl) return '';
    const e = await lfs.getEntryWithUrl(`file:/${letter}:/`);
    const n = String(e && e.name || '').replace(/[\\/]+$/, '').trim();
    if (!n || /^[A-Za-z]:?$/.test(n)) return '';
    return n.replace(/\s*\([A-Za-z]:\)\s*$/, '');
  } catch (e) { return ''; }
}

async function listDrives() {
  if (await detectMac()) {
    let names = [];
    try { names = await fsAdapter.readdir('/Volumes'); } catch (e) { return []; }
    const out = [];
    for (const n of names) {
      if (String(n).startsWith('.')) continue;
      const root = '/Volumes/' + n;
      if (!(await fsAdapter.isDir(root))) continue; // the boot volume is a symlink to /
      out.push({ root, label: String(n), names: await folderNames(root), system: false });
    }
    return out;
  }
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  // A drive counts as attached if either a stat or a listing of its root works (UXP is
  // inconsistent about stat on a bare drive root).
  const found = await Promise.all(letters.map(async (l) => {
    if (await fsAdapter.exists(l + ':\\')) return true;
    try { await fsAdapter.readdir(l + ':\\'); return true; } catch (e) { return false; }
  }));
  const out = [];
  for (let i = 0; i < letters.length; i++) {
    if (!found[i]) continue;
    const root = letters[i] + ':\\';
    const system = letters[i] === 'C';
    let names = [];
    let label = '';
    let source = '';
    if (!system) {
      label = await windowsLabel(letters[i]);
      if (label) source = 'Windows';
      names = await folderNames(root);
      try {
        const inf = await withPath(root + 'autorun.inf', (x) => nodeFs.readFile(x, { encoding: 'utf-8' }));
        const m = /^\s*label\s*=\s*(.+)$/im.exec(String(inf));
        if (m && !label) { label = m[1].trim(); source = 'autorun.inf'; }
      } catch (e) { /* most drives have none */ }
    }
    out.push({ root, label, labelSource: source, names, system });
  }
  return out;
}

// state: { project, drives: [{ root, why, crawl }], checkedAt, error }
let intel = { project: '', drives: [], checkedAt: 0, error: '' };
let intelRunning = null;

async function computeIntel(oldPaths, info, linkedPaths) {
  const drives = await listDrives();
  const byRoot = new Map();
  // short = the grey text next to the drive, detail = its hover text.
  // Shown as "Matched via a; b; c" (see matchedVia), so shorts are stored without that prefix.
  const add = (root, short, detail, crawl) => {
    const k = root.toLowerCase();
    if (!byRoot.has(k)) byRoot.set(k, { root, why: [], details: [], crawl: false });
    const d = byRoot.get(k);
    if (!d.why.includes(short)) d.why.push(short);
    d.details.push(detail);
    d.crawl = d.crawl || crawl;
  };
  const exists = (p) => fsAdapter.exists(p);
  const report = [];
  const probed = await Engine.probeDrives(oldPaths, drives.filter((d) => !d.system).map((d) => d.root), exists, 3, report);
  for (const p of probed) {
    const sys = drives.find((d) => d.root === p.root && d.system);
    const sameDrive = p.root.toLowerCase() === String(p.from).toLowerCase();
    if (p.same) add(p.root, 'known file path', `${p.sample} is still at its original path: ${p.path}`, !sys);
    else if (sameDrive) add(p.root, 'known file path (moved folder)', `${p.sample} is on the same drive in a different folder: ${p.path}`, !sys);
    else add(p.root, 'known file path (from different drive)', `${p.sample} was on ${p.from} and is here: ${p.path}`, !sys);
  }
  // Drives the project's linked (online) clips are on: they belong to this job, so they are
  // listed too, even though nothing on them needs relinking.
  const linkedBy = new Map();
  for (const p of linkedPaths || []) {
    const v = Engine.oldVolume(p);
    if (!v) continue;
    const k = v.toLowerCase();
    if (!linkedBy.has(k)) linkedBy.set(k, { vol: v, n: 0 });
    linkedBy.get(k).n++;
  }
  for (const { vol, n } of linkedBy.values()) {
    const drive = drives.find((d) => d.root.toLowerCase() === vol.toLowerCase());
    if (!drive) continue;
    add(drive.root, 'online project files', `${n} of this project's online clip(s) are on this drive`, !drive.system);
  }
  const projName = info ? (info.fileName || info.name) : '';
  const named = Engine.matchDrivesByName(projName, drives.filter((d) => !d.system));
  for (const n of named) {
    if (n.kind === 'drive') add(n.root, 'drive name', `Drive name "${n.name}" matches "${n.word}" in the project name`, true);
    else add(n.root, 'folder name', `Folder "${n.name}" matches "${n.word}" in the project name`, true);
  }
  // The system drive is never listed (it would never be searched, so the list stays honest).
  for (const d of drives) if (d.system) byRoot.delete(d.root.toLowerCase());
  const result = Array.from(byRoot.values());
  // What the check saw. Not logged since v0.5.12 (Jacob: one line per check); kept for debugging.
  const diag = [];
  diag.push(`  project words: ${Engine.nameTokens(projName).join(', ') || '(none left after dropping numbers and generic words)'}`);
  for (const d of drives) {
    if (d.system) { diag.push(`  ${d.root} system drive: never listed or searched (add folders on it as search roots)`); continue; }
    const shown = d.names;
    diag.push(`  ${d.root} drive name: ${d.label ? '"' + d.label + '"' + (d.labelSource ? ' (' + d.labelSource + ')' : '') : 'not readable'} · ${shown.length} folder name(s)${shown.length ? ': ' + shown.slice(0, 12).join(', ') + (shown.length > 12 ? ', …' : '') : ''}`);
  }
  if (!drives.length) diag.push('  no attached drives could be read');
  for (const { vol, n } of linkedBy.values()) {
    const attached = drives.some((d) => d.root.toLowerCase() === vol.toLowerCase());
    const sys = drives.some((d) => d.system && d.root.toLowerCase() === vol.toLowerCase());
    diag.push(`  ${n} linked clip(s) on ${vol}: ${sys ? 'system drive, not listed' : attached ? 'drive listed' : 'drive not found among attached drives'}`);
  }
  if (!report.length) diag.push(`  quick probe: none of the ${oldPaths.length} offline clip path(s) start with a drive${oldPaths[0] ? ' (first: ' + oldPaths[0] + ')' : ''}`);
  for (const r of report) {
    diag.push(`  quick probe, ${r.clips} offline clip(s) from ${r.from}: ` + (r.found && r.stillThere ? 'some still at the original path (drive listed), some found on another drive'
      : r.found ? 'found on another drive'
      : r.stillThere === r.tried ? 'still at the original path, so that drive is listed'
      : r.stillThere ? 'some still at the original path (drive listed), the rest not found on any attached drive'
      : `not found on any attached drive (checked ${r.tried - r.stillThere} missing clip(s), same path and with leading folders dropped)`));
  }
  result.diag = diag;
  return result;
}

// Runs only when the panel opens and when ↻ is pressed, so the list never changes under you.
async function detectIntel(why) {
  if (busy || !settings.intelligentSearch) return;
  if (intelRunning) return intelRunning;
  intelRunning = (async () => {
    intel = Object.assign({}, intel, { checking: true });
    renderIntelSub();
    let key = '';
    try {
      const info = await currentProjectInfo();
      key = info ? (info.guid || info.path || info.name) : '';
      if (!info) {
        intel = { project: '', drives: [], checkedAt: 0, error: 'No project open yet. It checks when a project opens.' };
        if (why === 'button') log('Intelligent Search: Premiere reports no open project.');
        return;
      }
      const all = await collectOfflineClips(null, true);
      const clips = all.filter((c) => c.offline !== false);
      const linked = all.filter((c) => c.offline === false).map((c) => c.oldPath).filter(Boolean);
      const drives = await computeIntel(clips.map((c) => c.oldPath).filter(Boolean), info, linked);
      intel = { project: key, drives, checkedAt: Date.now(), error: '', offline: clips.length };
      log(`Intelligent Search (${why || 'check'}) for ${info.name}: ${drives.length ? drives.map((d) => d.root).join(', ') : 'no matching drives'}.`);
    } catch (e) {
      intel = { project: key, drives: [], checkedAt: 0, error: 'Check failed: ' + String(e && e.message || e) };
      log('Intelligent Search check failed: ' + (e && e.stack || e));
    } finally {
      intelRunning = null;
      renderIntelSub();
    }
  })();
  return intelRunning;
}

// "Launch" means the first time the panel sees a project: Premiere often loads the panel
// before any project is open. So the check runs when the panel opens, when a project is
// opened or switched to, when the box is switched on, and on ↻ / Check again. Never during or right before a run.
let intelEventTimer = null;
function intelOnProjectChange() {
  clearTimeout(intelEventTimer);
  intelEventTimer = setTimeout(() => detectIntel('project opened'), 800);
}
try {
  const names = new Set();
  const C = ppro.Constants && ppro.Constants.ProjectEvent;
  if (C) { names.add(C.OPENED); names.add(C.ACTIVATED); }
  if (ppro.ProjectEvent) { names.add(ppro.ProjectEvent.EVENT_OPENED); names.add(ppro.ProjectEvent.EVENT_ACTIVATED); }
  names.delete(undefined);
  for (const n of names) {
    try { ppro.EventManager.addGlobalEventListener(n, intelOnProjectChange); } catch (e) { /* try the others */ }
  }
} catch (e) { /* events not available; the mouse fallback below covers it */ }
// Fallback if the events don't fire: when the pointer comes into the panel and the list was
// made for no project or another project, check for the open one.
async function intelCatchUp() {
  if (busy || intelRunning) return;
  const info = await currentProjectInfo();
  const key = info ? (info.guid || info.path || info.name) : '';
  if (key && key !== intel.project) detectIntel('project opened');
}

function matchedVia(d) { return 'Matched via ' + d.why.join('; '); }

function renderIntelSub() {
  const el = $('intelSub');
  if (!el) return;
  if (intel.checking) { el.innerHTML = '<div class="dim">Checking attached drives…</div>'; return; }
  const again = () => { const a = document.createElement('span'); a.className = 'tool'; a.textContent = 'Check again';
    a.addEventListener('click', () => detectIntel('button')); el.appendChild(a); };
  if (intel.error) { el.innerHTML = `<span class="dim">${esc(intel.error)}</span>`; again(); return; }
  if (!intel.checkedAt) { el.innerHTML = '<span class="dim">Not checked yet.</span>'; again(); return; }
  if (!intel.drives.length) {
    el.innerHTML = `<span class="dim">No matching drives attached${intel.offline === 0 ? ' (no offline clips)' : ''}.</span>`;
    again(); return;
  }
  el.innerHTML = intel.drives.map((d) =>
    `<div class="intelDrive"><span class="intelRoot">${esc(d.root)}</span> <span class="dim intelWhy">${esc(matchedVia(d))}</span>`
    + `<div class="hoverTip">${(d.details || []).map((x) => `<div>${esc(x)}</div>`).join('')}</div></div>`).join('');
  // Premiere's own tooltips put everything on one line, so the details are a small popup
  // with one line per match, shown while the pointer is on the grey text.
  el.querySelectorAll('.intelDrive').forEach((row) => {
    const why = row.querySelector('.intelWhy');
    const tip = row.querySelector('.hoverTip');
    if (!why || !tip) return;
    why.addEventListener('mouseenter', () => tip.classList.add('show'));
    why.addEventListener('mouseleave', () => tip.classList.remove('show'));
  });
  again();
}

function moveRoot(i, d) {
  const j = i + d;
  if (j < 0 || j >= settings.roots.length) return;
  const t = settings.roots[i]; settings.roots[i] = settings.roots[j]; settings.roots[j] = t;
  save(); renderRoots();
}

function addRoot(p) {
  p = String(p || '').trim().replace(/^"|"$/g, '');
  if (!p) return;
  if (/^[A-Za-z]:$/.test(p)) p += '\\';
  if (settings.roots.some((r) => r.toLowerCase() === p.toLowerCase())) return;
  settings.roots.push(p); save(); renderRoots();
}

function renderOptions() {
  $('optNameOnly').checked = !!settings.allowUniqueNameOnly;
  $('optOverride').checked = !!settings.overrideCompat;
  $('optRemember').checked = !!settings.rememberMappings;
  $('optAutoGeneric').checked = !!settings.autoFixGeneric;
  $('dOptMergeBins').checked = !!settings.dupMergeBins;
  $('dOptRemoveEmpty').checked = !!settings.dupRemoveEmpty;
  $('dOptNotes').checked = !!settings.dupNoteBins;
  renderAutoNote();
  refreshMappingCount();
}

async function refreshMappingCount() {
  const info = await currentProjectInfo();
  $('mappingCount').textContent = info
    ? `${projectMappings(info).length} remembered mapping(s) for ${info.name}`
    : 'No project open';
}

// Report view: detailed (name, paths, reason, candidate buttons) or compact (names only,
// same colours, details in the hover tooltip). The choice is remembered.
let lastRendered = null;
function updateViewToggle() {
  const t = settings.compactReport ? 'Detailed view' : 'Compact view';
  $('viewToggle').textContent = t;
  if ($('gViewToggle')) $('gViewToggle').textContent = t;
  if ($('dViewToggle')) $('dViewToggle').textContent = t;
}
function renderReport(clips, plan, results) {
  lastRendered = { clips, plan, results };
  updateViewToggle();
  const byId = new Map(clips.map((c) => [c.id, c]));
  const okCount = results ? results.filter((r) => !r.error).length : 0;
  const failed = results ? results.filter((r) => r.error) : [];
  const unresolved = plan ? plan.unresolved : clips.map((c) => ({ id: c.id, reason: 'not searched yet' }));
  const sum = [];
  sum.push(`${clips.length} offline clip(s)`);
  if (results) sum.push(`<span class="sumOk">${okCount} relinked</span>`);
  if (failed.length) sum.push(`<span class="sumErr">${failed.length} failed</span>`);
  if (plan) sum.push(`<span class="sumFail">${unresolved.length} not found</span>`);
  if (plan) sum.push(`${plan.stats.dirsCrawled} folder(s) searched`);
  $('summary').innerHTML = '· ' + sum.join(' · ');
  if (settings.compactReport) return renderCompact(clips, plan, results);

  const parts = [];
  for (const f of failed) {
    const c = byId.get(f.id);
    parts.push(`<div class="item err"><div class="name">${esc(c.name)}</div><div class="old">was: ${esc(c.oldPath)}</div><div class="new">tried: ${esc(f.newPath)}</div><div class="why">${esc(f.error)}</div></div>`);
  }
  for (const u of unresolved) {
    const c = byId.get(u.id);
    const cands = (u.candidates || []).map((p, i) => `<button data-id="${u.id}" data-i="${i}">Use ${esc(p)}</button>`).join('');
    parts.push(`<div class="item ${plan ? 'fail' : 'pending'}"><div class="name">${esc(c.name)}</div><div class="old">was: ${esc(c.oldPath || '(no path)')}</div><div class="why">${esc(u.reason)}</div>${cands ? `<div class="cands">${cands}</div>` : ''}</div>`);
  }
  if (results && okCount) {
    parts.push(`<div class="groupTitle">${okCount} relinked</div>` + results.filter((r) => !r.error).map((r) => {
      const c = byId.get(r.id);
      return `<div class="item ok"><div class="name">${esc(c.name)}</div><div class="new">${esc(r.newPath)}</div><div class="why">${esc(r.how)}</div></div>`;
    }).join(''));
  }
  if (!parts.length) {
    parts.push(`<div class="empty">${clips.length ? 'Nothing left to fix.' : 'No offline clips in this project.'}</div>`);
  }
  $('report').innerHTML = parts.join('');
  $('report').querySelectorAll('.cands button').forEach((b) => b.addEventListener('click', () => {
    const u = unresolved.find((x) => String(x.id) === b.getAttribute('data-id'));
    pickCandidate(byId.get(u.id), u.candidates[Number(b.getAttribute('data-i'))]);
  }));
}

function renderCompact(clips, plan, results) {
  const byId = new Map(clips.map((c) => [c.id, c]));
  const ok = results ? results.filter((r) => !r.error) : [];
  const failed = results ? results.filter((r) => r.error) : [];
  const unresolved = plan ? plan.unresolved : clips.map((c) => ({ id: c.id, reason: 'not searched yet' }));
  const line = (cls, c, tip, extra) =>
    `<div class="cItem ${cls}" title="${esc(tip)}">${esc(c.name)}${extra ? ` <span class="dim">${esc(extra)}</span>` : ''}</div>`;
  const parts = [];
  const notFixed = failed.length + unresolved.length;
  if (notFixed && results) parts.push(`<div class="compactGroup">${notFixed} need attention</div>`);
  for (const f of failed) {
    const c = byId.get(f.id);
    parts.push(line('err', c, `was: ${c.oldPath}\ntried: ${f.newPath}\n${f.error}`));
  }
  for (const u of unresolved) {
    const c = byId.get(u.id);
    const n = (u.candidates || []).length;
    parts.push(line(plan ? 'fail' : 'pending', c, `was: ${c.oldPath || '(no path)'}\n${u.reason}`,
      n ? `(${n} possible file${n > 1 ? 's' : ''}, pick in detailed view)` : ''));
  }
  if (ok.length) {
    parts.push(`<div class="compactGroup">${ok.length} relinked</div>`);
    for (const r of ok) parts.push(line('ok', byId.get(r.id), `${r.newPath}\n${r.how}`));
  }
  if (!parts.length) parts.push(`<div class="empty">${clips.length ? 'Nothing left to fix.' : 'No offline clips in this project.'}</div>`);
  $('report').innerHTML = parts.join('');
}

// ---------------------------------------------------------------- actions

async function doScan() {
  status('Reading the project…');
  const clips = await collectOfflineClips((n) => status(`Reading the project… ${n} items`));
  lastScan = clips;
  log(`Found ${clips.length} offline clip(s).`);
  renderReport(clips, null, null);
  status(clips.length ? `${clips.length} offline clip(s). Press "Scan & Link Media".` : 'No offline clips in this project.');
  return clips;
}

// Several relinks are kept in flight at once so Premiere is never waiting on the panel
// between calls. Any call that throws (rather than returning false) is retried on its own
// afterwards, in case Premiere objected to the overlap.
// Premiere 26 handles these calls one after another (v0.4.0 log: overlap 12.0× with 12 sent),
// so sending more only makes each call wait longer. A few in flight keeps Premiere busy.
// Premiere does the relinks one after another (1, 3, 12 and 24 at once all took the same
// time), so a few in flight is plenty.
const parallelCount = () => 3;

// Timing report for one relink run, so slow clips can be traced to a file type or drive.
// "Overlap" = total time spent inside Premiere calls ÷ wall-clock time: about 1 means
// Premiere handled the calls one after another, however many the panel sent at once.
function logTiming(timed, wallMs, byId) {
  if (!timed.length) return;
  const busy = timed.reduce((a, r) => a + r.ms, 0) || 1;
  const overlap = busy / Math.max(1, wallMs);
  // When Premiere works one clip at a time, a call's own duration includes waiting in line,
  // so the useful number is each clip's share of the wall-clock time.
  const real = (sumMs) => Math.round(sumMs / overlap);
  log(`Timing: ${timed.length} clips in ${(wallMs / 1000).toFixed(1)}s = ${Math.round(wallMs / timed.length)} ms of Premiere time per clip. ` +
      `Overlap ${overlap.toFixed(1)}× with ${parallelCount()} sent at a time.`);
  const group = (keyOf) => {
    const g = new Map();
    for (const r of timed) {
      const k = keyOf(r);
      const e = g.get(k) || { n: 0, sum: 0 };
      e.n++; e.sum += r.ms;
      g.set(k, e);
    }
    return Array.from(g.entries()).sort((a, b) => b[1].sum - a[1].sum)
      .map(([k, e]) => `${k} ${e.n}× ~${real(e.sum / e.n)} ms each (${Math.round(100 * e.sum / busy)}% of the time)`).join('; ');
  };
  const ext = (r) => ((r.newPath.match(/\.([^.\\/]+)$/) || [, '?'])[1]).toUpperCase();
  const place = (r) => { const p = r.newPath.split(/[\\/]+/).filter(Boolean); return p.slice(0, Math.min(2, p.length - 1)).join('\\') || '?'; };
  log(`  by file type: ${group(ext)}`);
  log(`  by location: ${group(place)}`);
  log(`  by method: ${group((r) => r.method + (r.samePath ? ' (same path)' : ' (moved file)'))}`);
  const slow = timed.slice().sort((a, b) => b.ms - a.ms).slice(0, 10);
  log('  slowest (time including waiting in line):');
  for (const r of slow) log(`    ${r.ms} ms  ${byId.get(r.id).name}  (${r.newPath})`);
}

async function applyPlan(clips, plan, range) {
  const [p0, p1] = range || [0, 1];
  const byId = new Map(clips.map((c) => [c.id, c]));
  const total = plan.matches.length;
  const results = new Array(total);
  const retry = [];
  let next = 0;
  let done = 0;
  let lastPaint = 0;
  const t0 = Date.now();
  const paint = (force) => {
    const now = Date.now();
    if (!force && now - lastPaint < 250) return;
    lastPaint = now;
    status(`Relinking ${done} / ${total}…`);
    progress(p0 + (p1 - p0) * (total ? done / total : 1));
  };
  const one = async (i) => {
    const m = plan.matches[i];
    const c = byId.get(m.id);
    const t = Date.now();
    const r = await relinkClip(c, m.newPath);
    const samePath = String(m.newPath).toLowerCase() === String(c.oldPath || '').toLowerCase();
    results[i] = { id: m.id, newPath: m.newPath, how: m.how, error: r.error, ms: Date.now() - t, samePath, method: r.method || 'relink' };
    return r;
  };
  const worker = async () => {
    while (!stopRequested && next < total) {
      const i = next++;
      const r = await one(i);
      if (r.threw) retry.push(i);
      done++;
      paint(false);
    }
  };
  paint(true);
  await Promise.all(Array.from({ length: Math.min(parallelCount(), total) }, worker));
  const wallMs = Date.now() - t0;
  for (const i of retry) {
    if (stopRequested) break;
    await one(i);
  }
  if (stopRequested && next < total) log(`Stopped after ${next} of ${total} relinks.`);
  const out = results.filter(Boolean);
  for (const r of out) if (r.error) log(`Could not relink ${byId.get(r.id).name}: ${r.error}`);
  const secs = (Date.now() - t0) / 1000;
  if (out.length) {
    log(`Relinked ${out.length} clip(s) in ${secs.toFixed(1)}s (${Math.round(secs * 1000 / out.length)} ms each on average` +
        `${retry.length ? `; ${retry.length} retried one by one` : ''}).`);
    logTiming(out.filter((r) => !retry.includes(results.indexOf(r))), wallMs, byId);
  }
  return out;
}

function rememberMappings(info, mappings) {
  if (!settings.rememberMappings || !info || !mappings.length) return;
  saveProjectMappings(info, mappings, false);
  refreshMappingCount();
}

async function doRelinkAll() {
  progress(0);
  const info = await currentProjectInfo();
  const clips = await doScan();
  if (!clips.length) { progress(null); return; }
  const roots = [];
  const guessRoots = [];
  const has = (list, r) => list.some((x) => x.toLowerCase() === r.toLowerCase());
  for (const r of settings.roots) {
    if (r === INTEL) {
      if (!settings.intelligentSearch) continue;
      // Uses the list shown under the checkbox (checked when the panel opened, or with ↻),
      // so what gets searched is visible before the run.
      const drives = [];
      for (const d of intel.drives) {
        if (await fsAdapter.exists(d.root)) drives.push(d);
        else log(`Intelligent Search: ${d.root} is no longer attached, skipping it.`);
      }
      log(!intel.checkedAt ? 'Intelligent Search: not checked yet (press ↻), so no drives added.'
        : drives.length
        ? `Intelligent Search: ${drives.map((d) => `${d.root} (${matchedVia(d)})`).join(', ')}`
        : 'Intelligent Search: no matching drives in the list.');
      for (const d of drives) {
        if (d.crawl) { if (!has(roots, d.root)) roots.push(d.root); }
        else if (!has(guessRoots, d.root)) guessRoots.push(d.root);
      }
      continue;
    }
    if (has(roots, r)) continue;
    if (await fsAdapter.exists(r)) roots.push(r);
    else log(`Skipping unreachable root: ${r}`);
  }
  progress(0.05);
  status('Matching…');
  const t0 = Date.now();
  const plan = await Engine.planRelinks(clips.map((c) => ({ id: c.id, name: c.name, oldPath: c.oldPath })), {
    roots,
    guessRoots,
    fs: fsAdapter,
    savedMappings: projectMappings(info),
    allowUniqueNameOnly: settings.allowUniqueNameOnly,
    log,
    shouldStop: () => stopRequested,
    onProgress: (p) => status(`Searching… ${p.dirs} folders (${p.dir})`),
    onMatched: (n, total) => progress(0.05 + 0.45 * (total ? n / total : 1)),
  });
  log(`Matched ${plan.matches.length} of ${clips.length} in ${((Date.now() - t0) / 1000).toFixed(1)}s ` +
      `(${plan.stats.atOldPath} still at original path, ${plan.stats.fromSaved} remembered, ${plan.stats.fromGuess} guessed, ${plan.stats.fromSearch} searched, ` +
      `${plan.stats.fromMapping} via mappings, ${plan.stats.fromNameOnly} by name only; ${plan.stats.dirsCrawled} folders crawled).`);
  status(`Relinking ${plan.matches.length} clip(s)…`);
  progress(0.5);
  const results = await applyPlan(clips, plan, [0.5, 1]);
  if (settings.autoFixGeneric && !stopRequested) await autoFixGeneric(clips, results);
  rememberMappings(info, plan.mappings);
  lastReport = { clips, plan, results, info };
  renderReport(clips, plan, results);
  const ok = results.filter((r) => !r.error).length;
  status(`Done. Relinked ${ok} of ${clips.length}. ${clips.length - ok} need attention.`);
  progress(stopRequested ? ok / Math.max(1, clips.length) : 1, !stopRequested);
}

// The person picked one of several same-named files. Relink it, learn the mapping,
// and see if that mapping finds any of the other missing clips.
async function pickCandidate(c, path) {
  if (busy || !lastReport) return;
  setBusy(true);
  logStart(`Use picked file for ${c.name}`);
  try {
    const { error: err } = await relinkClip(c, path);
    if (err) { log(`Could not relink ${c.name}: ${err}`); return; }
    log(`Relinked ${c.name} to ${path}`);
    const { clips, plan, results } = lastReport;
    results.push({ id: c.id, newPath: path, how: 'picked by you', error: null });
    const mapping = Engine.deriveMapping(c.oldPath, path);
    const rest = plan.unresolved.filter((u) => u.id !== c.id);
    const restClips = rest.map((u) => clips.find((x) => x.id === u.id)).filter((x) => x && x.oldPath);
    const sub = await Engine.planRelinks(restClips.map((x) => ({ id: x.id, name: x.name, oldPath: x.oldPath })), {
      roots: [], fs: fsAdapter, savedMappings: mapping ? [mapping] : [], log,
    });
    const subResults = await applyPlan(clips, sub);
    results.push(...subResults);
    if (subResults.length) log(`That choice relinked ${subResults.filter((r) => !r.error).length} more clip(s).`);
    const done = new Set(subResults.filter((r) => !r.error).map((r) => r.id).concat([c.id]));
    plan.unresolved = rest.filter((u) => !done.has(u.id));
    if (mapping) rememberMappings(lastReport.info, [mapping]);
    renderReport(clips, plan, results);
  } finally {
    setBusy(false);
  }
}

// ---------------------------------------------------------------- Generic Import Error
// Premiere caches a failed open as a tiny "<name>-<GUID>.ims" record (only a non-zero
// mOpenResult) and then reports "The importer reported a generic error" for that file without
// trying it again, even though the file is fine. The fix (tested with Jacob, 2026-11-23, Premiere
// open, no restart): move that record out of Media Cache Files, then relink to the same path.
// Records are moved to "FileFixer Removed Records\<date_time>" next to the cache folder, never deleted.

let homeDir = null;
async function getHome() {
  if (homeDir !== null) return homeDir;
  homeDir = '';
  try { const h = require('os').homedir(); if (h) homeDir = String(h); } catch (e) { /* not in this UXP */ }
  if (!homeDir) {
    // The plugin's data folder lives under the home folder on both systems.
    try {
      const f = await uxp.storage.localFileSystem.getDataFolder();
      const p = String(f && f.nativePath || '');
      const win = /^(.*?)[\\/]AppData[\\/]/i.exec(p);
      const mac = /^(\/Users\/[^/]+)\//.exec(p);
      homeDir = win ? win[1] : mac ? mac[1] : '';
    } catch (e) { /* unknown */ }
  }
  return homeDir;
}

async function readText(p) { return withPath(p, (x) => nodeFs.readFile(x, { encoding: 'utf-8' })); }

// Premiere's own cache location (Settings > Media Cache) is kept in the Windows registry
// (HKCU\Software\Adobe\Common <ver>\Media Cache\FolderPath, confirmed on Jacob's PC 2026-11-23),
// not in the prefs file, and panels can't read the registry. So: default folder + folders the user adds.
// [{ path, source: 'default' | 'custom', exists }]
async function cacheLocations() {
  const list = [];
  const add = (path, source) => {
    if (path && !list.some((x) => x.path.toLowerCase() === path.toLowerCase())) list.push({ path, source });
  };
  add(Cache.defaultCacheFilesDir(await getHome(), await detectMac()), 'default');
  for (const d of settings.cacheRoots) add(d, 'custom');
  for (const x of list) x.exists = await fsAdapter.isDir(x.path);
  return list;
}

const CACHE_SOURCE = { default: 'Premiere default', custom: 'added by you' };
let cacheRenderSeq = 0;
async function renderCacheRoots() {
  const seq = ++cacheRenderSeq;
  const locs = await cacheLocations();
  if (seq !== cacheRenderSeq) return;
  const el = $('cacheRoots');
  el.innerHTML = '';
  locs.forEach((loc) => {
    const item = document.createElement('div');
    item.className = 'rootItem';
    const row = document.createElement('div');
    row.className = 'root' + (loc.exists ? '' : ' missing');
    row.innerHTML = `<span class="path">${esc(loc.path)}</span><span class="cacheSource">· ${esc(CACHE_SOURCE[loc.source])}${loc.exists ? '' : ', not found'}</span>`;
    const x = document.createElement('span');
    if (loc.source === 'custom') {
      x.className = 'icon'; x.textContent = '✕'; x.title = 'Remove';
      x.addEventListener('click', () => {
        settings.cacheRoots = settings.cacheRoots.filter((p) => p.toLowerCase() !== loc.path.toLowerCase());
        save(); renderCacheRoots();
      });
    } else {
      x.className = 'icon off'; x.textContent = '✕'; x.title = "Premiere's default folder, so it can't be removed";
    }
    row.appendChild(x);
    if (!loc.exists) row.title = 'This folder was not found. It will be skipped.';
    item.appendChild(row);
    el.appendChild(item);
  });
  if (!settings.cacheRoots.length) {
    const n = document.createElement('div');
    n.className = 'rootItem dim';
    n.textContent = "If you set your own Media Cache folder in Premiere's settings, add it below. Panels can't read that setting.";
    el.appendChild(n);
  }
}

async function addCacheRoot(p) {
  p = String(p || '').trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
  if (!p) return;
  // A cache folder (D:\Cache) holds "Media Cache Files"; the records are in there.
  const inner = Cache.joinDir(p, 'Media Cache Files');
  if (!/[\\/]Media Cache Files$/i.test(p) && await fsAdapter.isDir(inner)) p = inner;
  if (settings.cacheRoots.some((r) => r.toLowerCase() === p.toLowerCase())) return;
  settings.cacheRoots.push(p); save(); renderCacheRoots();
}

function runStamp() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}
async function ensureDir(p) {
  if (await fsAdapter.isDir(p)) return;
  try { await withPath(p, (x) => nodeFs.mkdir(x)); } catch (e) { /* checked below */ }
  if (!(await fsAdapter.isDir(p))) throw new Error('could not create ' + p);
}
// Moves one record into "FileFixer Removed Records\<stamp>" beside its Media Cache Files folder.
async function moveRecord(rec, stamp) {
  const parent = String(rec.dir).replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+$/, '');
  const b1 = Cache.joinDir(parent, 'FileFixer Removed Records');
  const b2 = Cache.joinDir(b1, stamp);
  await ensureDir(b1);
  await ensureDir(b2);
  const dest = Cache.joinDir(b2, rec.name);
  try {
    await withPath(rec.path, (x) => nodeFs.rename(x, x.startsWith('file:') ? asUrl(dest) : dest));
  } catch (e) {
    // Fallback: copy, then remove the original.
    const data = await readText(rec.path);
    await withPath(dest, (x) => nodeFs.writeFile(x, data, { encoding: 'utf-8' }));
    await withPath(rec.path, (x) => nodeFs.unlink(x));
  }
  if (await fsAdapter.exists(rec.path)) throw new Error('the record is still in the cache folder');
  return dest;
}

// targets: [{ c (clip record), path (file to link, exists), name }]
// opts: { fix, relink: 'failures' | 'all' | false, onProgress(i, n) }
// Returns one entry per target: { target, records, good, failures, moved, moveErrors, relinked, relinkError }.
async function fixGenericImport(targets, opts) {
  const locs = (await cacheLocations()).filter((l) => l.exists).map((l) => l.path);
  const { index, read, errors } = await Cache.indexCacheDirs(locs, { readdir: fsAdapter.readdir });
  log(`Import records: ${read.map((r) => `${r.count} in ${r.dir}`).join('; ') || 'no cache folder could be read'}.`);
  for (const e of errors) log(`  Could not read ${e.dir}: ${e.error}`);
  const found = await Cache.findFailures(targets.map((t, i) => ({ id: i, path: t.path })), index, { readFile: readText });
  const stamp = runStamp();
  const movedPaths = new Set();
  const out = [];
  for (let i = 0; i < targets.length; i++) {
    if (stopRequested) { log(`Stopped after ${i} of ${targets.length}.`); break; }
    const t = targets[i];
    const f = found[i];
    const r = { target: t, records: f.records, good: f.good, failures: f.failures, moved: [], moveErrors: [], relinked: false, relinkError: null };
    if (opts.fix) {
      for (const rec of f.failures) {
        const k = rec.path.toLowerCase();
        if (movedPaths.has(k)) { r.moved.push(rec); continue; }
        try {
          const dest = await moveRecord(rec, stamp);
          movedPaths.add(k);
          r.moved.push(rec);
          log(`Moved failed import record ${rec.name} (${Cache.hex32(rec.openResult)}) for ${t.name} to ${dest}`);
        } catch (e) {
          r.moveErrors.push(`${rec.name}: ${e && e.message || e}`);
          log(`Could not move ${rec.path}: ${e && e.message || e}`);
        }
      }
    }
    const shouldRelink = opts.relink === 'all' || (opts.relink === 'failures' && r.moved.length);
    if (shouldRelink) {
      const rr = await relinkClip(t.c, t.path);
      r.relinked = !rr.error;
      r.relinkError = rr.error;
    }
    out.push(r);
    if (opts.onProgress) opts.onProgress(i + 1, targets.length);
  }
  const fixedRecs = out.reduce((a, r) => a + r.moved.length, 0);
  if (opts.fix) log(`Moved ${fixedRecs} failed import record(s)${fixedRecs ? ` to "FileFixer Removed Records\\${stamp}" next to the cache folder` : ''}.`);
  return out;
}

// Offline Media, "Automatically fix Generic Import Errors": after the relinks, every clip
// Premiere refused whose file is there gets its failed import records moved and is relinked again.
async function autoFixGeneric(clips, results) {
  const byId = new Map(clips.map((c) => [c.id, c]));
  const targets = [];
  for (const r of results) {
    if (!r.error || !byId.has(r.id)) continue;
    if (isAeProject(r.newPath)) continue; // AE comps have no import record (see relinkAeComp)
    if (await fsAdapter.exists(r.newPath)) targets.push({ c: byId.get(r.id), path: r.newPath, name: byId.get(r.id).name, r });
  }
  if (!targets.length) return;
  status(`Checking ${targets.length} refused clip(s) for Generic Import Errors…`);
  log(`Generic Import Error check: ${targets.length} clip(s) Premiere refused although the file is there.`);
  const res = await fixGenericImport(targets, { fix: true, relink: 'failures' });
  let fixed = 0;
  for (const f of res) {
    const r = f.target.r;
    if (f.relinked) { r.error = null; r.how = (r.how ? r.how + ' · ' : '') + 'fixed a Generic Import Error'; fixed++; }
    else if (f.moved.length) r.error = `Moved ${f.moved.length} failed import record(s), but Premiere still refused it: ${f.relinkError || 'unknown reason'}`;
    else if (r.samePath) r.error += ' No failed import record was found for it, so this is a different problem: save, close Premiere, clear the media cache, reopen.';
  }
  log(`Generic Import Error check: fixed ${fixed} of ${targets.length}.`);
}

// Only clips with a failed import record (or still failing after a fix) are listed; clips that
// were merely offline are relinked but not shown (Jacob). Detailed/compact view is shared with
// Offline Media (settings.compactReport).
let lastGeneric = null;
function renderGenericReport(total, notAtPath, res, fixMode) {
  lastGeneric = { total, notAtPath, res, fixMode };
  updateViewToggle();
  const fixed = res.filter((r) => r.moved.length && r.relinked);
  const still = res.filter((r) => r.relinkError || r.moveErrors.length);
  const withFail = res.filter((r) => r.failures.length);
  const sum = [`${total} offline clip(s)`];
  if (fixMode) {
    sum.push(`<span class="sumOk">${fixed.length} fixed</span>`);
    if (still.length) sum.push(`<span class="sumErr">${still.length} still failing</span>`);
  } else {
    sum.push(`<span class="${withFail.length ? 'sumFail' : 'sumOk'}">${withFail.length} with a failed import record</span>`);
  }
  $('gSummary').innerHTML = '· ' + sum.join(' · ');
  const recs = (r) => r.failures.map((x) => `${x.name} (${Cache.hex32(x.openResult)})`).join(', ');
  const compact = settings.compactReport;
  const item = (cls, r, why) => compact
    ? `<div class="cItem ${cls}" title="${esc(r.target.path + '\n' + why)}">${esc(r.target.name)}</div>`
    : `<div class="item ${cls}"><div class="name">${esc(r.target.name)}</div><div class="old">${esc(r.target.path)}</div><div class="why">${esc(why)}</div></div>`;
  const group = (text) => `<div class="${compact ? 'compactGroup' : 'groupTitle'}">${text}</div>`;
  const parts = [];
  if (fixMode) {
    if (still.length) {
      if (compact) parts.push(group(`${still.length} still failing`));
      for (const r of still) {
        parts.push(item('err', r, r.moveErrors.length ? `Could not move the failed import record: ${r.moveErrors.join('; ')}`
          : r.moved.length ? `Moved ${r.moved.length} failed import record(s), but Premiere still refused it: ${r.relinkError}`
          : `No failed import record found, and Premiere refused it: ${r.relinkError}. Save, close Premiere, clear the media cache, reopen.`));
      }
    }
    if (fixed.length) parts.push(group(`${fixed.length} fixed`) + fixed.map((r) => item('ok', r, `Moved ${recs(r)} and relinked.`)).join(''));
  } else {
    for (const r of withFail) parts.push(item('fail', r, `Failed import record: ${recs(r)}. "Scan & Fix Errors" will move it and relink.`));
  }
  if (!parts.length) parts.push(`<div class="empty">${total ? (fixMode ? 'No failed import records found. Nothing to fix.' : 'No failed import records found.') : 'No offline clips in this project.'}</div>`);
  $('gReport').innerHTML = parts.join('');
}

async function doGeneric(fix) {
  progress(0);
  status('Reading the project…');
  const clips = await collectOfflineClips((n) => status(`Reading the project… ${n} items`));
  const atPath = [];
  for (const c of clips) if (c.oldPath && await fsAdapter.exists(c.oldPath)) atPath.push(c);
  const notAtPath = clips.length - atPath.length;
  log(`${clips.length} offline clip(s): ${atPath.length} still at their original path, ${notAtPath} moved or missing (Offline Media handles those).`);
  progress(0.1);
  let res = [];
  if (atPath.length) {
    status(fix ? 'Fixing…' : "Checking Premiere's import records…");
    res = await fixGenericImport(atPath.map((c) => ({ c, path: c.oldPath, name: c.name })), {
      fix, relink: fix ? 'all' : false,
      onProgress: (i, n) => { if (fix) status(`Fixing ${i} / ${n}…`); progress(0.1 + 0.9 * i / n); },
    });
  }
  renderGenericReport(clips.length, notAtPath, res, fix);
  if (fix) {
    const fixedN = res.filter((r) => r.moved.length && r.relinked).length;
    const stillN = res.filter((r) => r.relinkError || r.moveErrors.length).length;
    status(`Done. ${fixedN} fixed${stillN ? `, ${stillN} still failing` : ''}.`);
  } else {
    const n = res.filter((r) => r.failures.length).length;
    status(n ? `${n} clip(s) have a failed import record. Press "Scan & Fix Errors".` : 'No failed import records found.');
  }
  progress(stopRequested ? 0.5 : 1, !stopRequested);
}

// First log line of every action, so a pasted log always says which version produced it.
let pluginVersion = '';
function logStart(action) {
  log(`FileFixer ${pluginVersion ? 'v' + pluginVersion : '(version unknown)'} · ${action} · Intelligent Search: ${settings.intelligentSearch ? 'on' : 'off'} · Auto-fix Generic Import Errors: ${settings.autoFixGeneric ? 'on' : 'off'}`);
}

async function run(fn, action, target) {
  if (busy) return;
  ui = target || OFFLINE_UI;
  setBusy(true);
  logStart(action);
  try { await fn(); } catch (e) { log('Error: ' + (e && e.stack || e)); status('Error: ' + (e && e.message || e)); }
  finally { setBusy(false); ui = OFFLINE_UI; }
}

// ---------------------------------------------------------------- Duplicate Media
// Finds project items that point to the same file, anywhere in the project, and merges them.
// Rules (Jacob): never delete clips from timelines, and change only the project, never files.
// A duplicate that no sequence uses is taken out of the project. One that a sequence uses
// stays until the .prproj relink step points its timeline clips at the kept copy (Premiere's
// plugin API has no call that changes which project item a timeline clip uses).

const Dup = globalThis.DupEngine;
const DUP_UI = { log: 'dLog', status: 'dStatus', wrap: 'dProgressWrap', bar: 'dProgressBar' };
let lastDup = null;          // { tree, clips, byId, groups, sets, typical, items, bins, usageSeqs }
const dupChoices = new Map(); // group key (normalized path) -> kept item id, survives a rescan
const dupOpen = new Set();    // set keys whose identical files are shown

function labelName(i) {
  try {
    const E = ppro.Constants.ProjectItemColorLabel;
    for (const k of Object.keys(E)) if (E[k] === i && isNaN(Number(k))) return k.charAt(0) + k.slice(1).toLowerCase();
  } catch (e) { /* enum missing */ }
  return i == null ? '' : 'label ' + i;
}
function ticksOf(t) { try { return t == null ? null : String(t.ticks != null ? t.ticks : t.ticksNumber); } catch (e) { return null; } }
function secondsLabel(ticks) {
  if (ticks == null || ticks === '') return '';
  const s = Number(ticks) / 254016000000;
  if (!isFinite(s)) return String(ticks);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`;
}

// Walks every bin. Returns the bin tree (plain objects), the clips with a media path, and maps
// from id to the Premiere objects. Sequences are skipped. Merged and multicam clips are not
// duplicates themselves, but the media they use is never removed (lockPaths).
const BIN_TYPE = (() => { try { return ppro.Constants.ProjectItemType.BIN; } catch (e) { return null; } })();
async function readProjectTree(project, onProgress) {
  const root = await project.getRootItem();
  const items = new Map(), bins = new Map();
  const clips = [];
  const lockPaths = new Set();
  let seen = 0;
  const idOf = (x, fallback) => { try { const v = x.getId(); return v ? String(v) : fallback; } catch (e) { return fallback; } };
  const rootNode = { id: idOf(root, 'root'), name: '', bins: [], clips: [] };
  bins.set(rootNode.id, root);

  async function walk(folder, node, path) {
    let list = [];
    try { list = await folder.getItems(); } catch (e) { return; }
    for (const item of list) {
      seen++;
      if (onProgress && seen % 100 === 0) onProgress(seen);
      const id = idOf(item, 'i' + seen);
      let clip = null, sub = null;
      try { clip = ppro.ClipProjectItem.cast(item); } catch (e) { /* not a clip */ }
      let p = '';
      if (clip) { try { p = await clip.getMediaFilePath(); } catch (e) { p = ''; } }
      let isBin = false;
      if (!p) {
        try { sub = ppro.FolderItem.cast(item); } catch (e) { sub = null; }
        isBin = !!sub && (BIN_TYPE == null || item.type == null || item.type === BIN_TYPE);
      }
      if (isBin) {
        const b = { id, name: item.name, bins: [], clips: [], note: /^→ /.test(item.name || '') };
        bins.set(id, sub);
        node.bins.push(b);
        await walk(sub, b, path ? path + '/' + item.name : item.name);
        continue;
      }
      // Everything else lives in this bin (so a bin holding only a sequence or a title is
      // never "empty"), but only media with a path can be a duplicate.
      items.set(id, clip || item);
      node.clips.push(id);
      if (!clip || !p) continue;
      let seq = false;
      try { seq = await clip.isSequence(); } catch (e) { /* ignore */ }
      if (seq) continue;
      let special = false;
      try { special = (await clip.isMergedClip()) || (await clip.isMulticamClip()); } catch (e) { /* ignore */ }
      if (special) { lockPaths.add(Dup.normPath(p)); continue; }
      // The label is read for every item: the most common label per kind of file stands in
      // for Premiere's import default when judging "changed after import".
      let label;
      try { label = await clip.getColorLabelIndex(); } catch (e) { label = undefined; }
      clips.push({ id, name: item.name, path: p, binId: node.id, binPath: path || '(project root)', kind: Dup.kindOf(p), attrs: { label }, uses: 0, seqs: [], clip });
    }
  }
  await walk(root, rootNode, '');
  return { tree: rootNode, clips, items, bins, lockPaths, root };
}

// How many timeline clips use each project item, and in which sequences. Every track of every
// sequence is read, so nested and multicam source sequences count too.
async function readUsage(project, onProgress) {
  const uses = new Map(); // id -> { n, seqs:Set }
  const seqs = await project.getSequences();
  const CLIP = ppro.Constants.TrackItemType.CLIP;
  let si = 0;
  for (const seq of seqs) {
    si++;
    if (onProgress) onProgress(si, seqs.length);
    if (stopRequested) break;
    let seqName = '';
    try { seqName = seq.name || (await seq.getProjectItem()).name; } catch (e) { seqName = 'sequence ' + si; }
    for (const kind of ['Video', 'Audio']) {
      let count = 0;
      try { count = await seq[`get${kind}TrackCount`](); } catch (e) { continue; }
      for (let t = 0; t < count; t++) {
        let track, tis = [];
        try { track = await seq[`get${kind}Track`](t); tis = await track.getTrackItems(CLIP, false); } catch (e) { continue; }
        for (const ti of tis || []) {
          let pi = null;
          try { pi = await ti.getProjectItem(); } catch (e) { continue; }
          if (!pi) continue;
          let id = '';
          try { id = String(pi.getId()); } catch (e) { continue; }
          if (!uses.has(id)) uses.set(id, { n: 0, seqs: new Set() });
          const u = uses.get(id);
          u.n++; u.seqs.add(seqName);
        }
      }
    }
  }
  return { uses, seqCount: seqs.length };
}

// Attributes compared between copies. Only read for items that have a duplicate.
async function readDetails(c) {
  const a = c.attrs;
  const clip = c.clip;
  const MT = ppro.Constants.MediaType;
  const tryGet = async (fn) => { try { return await fn(); } catch (e) { return undefined; } };
  a.label = await tryGet(() => clip.getColorLabelIndex());
  a.offline = await tryGet(() => clip.isOffline());
  a.inV = ticksOf(await tryGet(() => clip.getInPoint(MT.VIDEO)));
  a.outV = ticksOf(await tryGet(() => clip.getOutPoint(MT.VIDEO)));
  a.inA = ticksOf(await tryGet(() => clip.getInPoint(MT.AUDIO)));
  a.outA = ticksOf(await tryGet(() => clip.getOutPoint(MT.AUDIO)));
  const fi = await tryGet(() => clip.getFootageInterpretation());
  if (fi) {
    a.fps = await tryGet(() => fi.getFrameRate());
    a.par = await tryGet(() => fi.getPixelAspectRatio());
  }
  a.lut = await tryGet(() => clip.getInputLUTID());
  a.proxy = await tryGet(() => clip.hasProxy());
  const mk = await tryGet(() => ppro.Markers.getMarkers(clip));
  if (mk) { const list = await tryGet(() => mk.getMarkers()); a.markers = list ? list.length : undefined; }
  // Source (master clip) effects: names plus each parameter's start value and keyframe count,
  // so two copies with the same effect but different settings show as different.
  const names = [];
  const sig = [];
  for (const mt of [MT.VIDEO, MT.AUDIO]) {
    const chain = await tryGet(() => clip.getComponentChain(mt));
    if (!chain) continue;
    let n = 0;
    try { n = chain.getComponentCount(); } catch (e) { n = 0; }
    for (let i = 0; i < n; i++) {
      let comp;
      try { comp = chain.getComponentAtIndex(i); } catch (e) { continue; }
      const dn = (await tryGet(() => comp.getDisplayName())) || (await tryGet(() => comp.getMatchName())) || '?';
      names.push(dn);
      const ps = [];
      let pc = 0;
      try { pc = comp.getParamCount(); } catch (e) { pc = 0; }
      for (let j = 0; j < pc; j++) {
        let prm;
        try { prm = comp.getParam(j); } catch (e) { continue; }
        const sv = await tryGet(() => prm.getStartValue());
        let v = sv && sv.value ? sv.value.value : undefined;
        if (v && typeof v === 'object') v = JSON.stringify(v);
        let kf = 0;
        try { kf = prm.isTimeVarying() ? (prm.getKeyframeListAsTickTimes() || []).length : 0; } catch (e) { kf = 0; }
        ps.push(String(v) + (kf ? `~${kf}` : ''));
      }
      sig.push(dn + '(' + ps.join(',') + ')');
    }
  }
  a.effectNames = names;
  a.effectSig = sig.join(';');
}

// Premiere puts its built-in effects (Motion, Opacity, Volume…) in every chain. The effect
// signature that most items of a kind share is "as imported"; anything else is an edit.
function finishEffects(clips) {
  const byKind = new Map();
  for (const c of clips) {
    if (!byKind.has(c.kind)) byKind.set(c.kind, new Map());
    const m = byKind.get(c.kind);
    const sig = c.attrs.effectSig || '';
    m.set(sig, (m.get(sig) || 0) + 1);
  }
  for (const c of clips) {
    let base = '', best = 0;
    for (const [sig, n] of byKind.get(c.kind)) if (n > best) { base = sig; best = n; }
    const sig = c.attrs.effectSig || '';
    if (sig === base) { c.attrs.effects = ''; continue; }
    // effects = what differs from the usual chain: added effects by name, else "changed settings".
    const baseNames = base ? base.split(';').map((x) => x.replace(/\(.*$/, '')) : [];
    const names = c.attrs.effectNames || [];
    const added = names.filter((n) => !baseNames.includes(n));
    const removed = baseNames.filter((n) => !names.includes(n));
    c.attrs.effects = added.length ? added.join(', ') : removed.length ? 'removed ' + removed.join(', ') : 'changed settings';
  }
}

async function dupRead(withDetails) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error('No project is open.');
  progress(0);
  status('Reading the project…');
  const t = await readProjectTree(project, (n) => status(`Reading the project… ${n} items`));
  progress(0.15);
  let groups = Dup.groupDuplicates(t.clips);
  // Subclips share their parent's media path but are not duplicates: keep only the items that
  // Premiere lists when subclips are ignored.
  for (const g of groups) {
    try {
      const found = await g.members[0].clip.findItemsMatchingMediaPath(g.members[0].path, true);
      const ids = new Set((found || []).map((x) => { try { return String(x.getId()); } catch (e) { return ''; } }));
      if (ids.size) {
        const subs = g.members.filter((c) => !ids.has(c.id));
        if (subs.length) { g.members = g.members.filter((c) => ids.has(c.id)); for (const s of subs) s.subclip = true; }
      }
    } catch (e) { /* older Premiere: keep all */ }
  }
  groups = groups.filter((g) => g.members.length > 1);
  log(`${t.clips.length} media item(s) in ${t.bins.size - 1} bin(s); ${groups.length} file(s) imported more than once.`);
  status('Checking which items the sequences use…');
  const u = await readUsage(project, (i, n) => { status(`Checking sequences… ${i} / ${n}`); progress(0.15 + 0.45 * i / Math.max(1, n)); });
  for (const c of t.clips) {
    const x = u.uses.get(c.id);
    if (x) { c.uses = x.n; c.seqs = Array.from(x.seqs); }
    if (t.lockPaths.has(Dup.normPath(c.path))) c.locked = true;
  }
  log(`${u.seqCount} sequence(s) read.`);
  const dupClips = groups.flatMap((g) => g.members);
  if (withDetails) {
    let i = 0;
    for (const c of dupClips) {
      if (stopRequested) break;
      i++;
      if (i % 10 === 0) { status(`Comparing duplicates… ${i} / ${dupClips.length}`); progress(0.6 + 0.4 * i / dupClips.length); }
      await readDetails(c);
    }
    finishEffects(dupClips);
  }
  const typical = Dup.typicalByKind(dupClips);
  // Labels: judged against every item in the project, not only the duplicates.
  const allTyp = Dup.typicalByKind(t.clips);
  for (const k of Object.keys(typical)) if (allTyp[k]) typical[k].label = allTyp[k].label;
  return Object.assign(t, { project, groups, typical, byId: new Map(t.clips.map((c) => [c.id, c])) });
}

async function doDupScan() {
  const r = await dupRead(true);
  const sets = Dup.buildSets(r.groups, settings.dupRule, r.typical);
  // Earlier picks for the same file win over the rule.
  for (const g of r.groups) {
    const k = dupChoices.get(g.key);
    if (k && g.members.some((c) => c.id === k)) g.keep = k;
  }
  for (const s of sets) s.keepBin = Dup.setKeepBin(s);
  lastDup = Object.assign(r, { sets });
  renderDupReport();
  const used = r.groups.reduce((n, g) => n + g.members.filter((c) => c.id !== g.keep && c.uses > 0).length, 0);
  status(r.groups.length
    ? `${r.groups.length} duplicated file(s) in ${sets.length} set(s). Pick what to keep, then press "Merge Duplicates".`
    : 'No duplicates found.');
  if (used) log(`${used} duplicate(s) that would be dropped are used in timelines; those need the .prproj relink step.`);
  progress(stopRequested ? 0.5 : 1, !stopRequested);
}

function copyLine(c, g, diffs) {
  const kept = c.id === g.keep;
  const a = c.attrs || {};
  const bits = [];
  bits.push(c.uses ? `used ${c.uses}× in ${c.seqs.length} sequence${c.seqs.length === 1 ? '' : 's'}` : 'not in any sequence');
  const edits = Dup.editsOf(c, lastDup.typical);
  bits.push(edits.length ? 'changed: ' + edits.join(', ') : 'as imported');
  const shown = diffs.filter((f) => f !== 'name').map((f) => {
    let v = f === 'label' ? labelName(a.label) : a[f];
    if (/^(in|out)[VA]$/.test(f)) v = secondsLabel(v);
    if (f === 'effects') v = a.effects || 'none';
    return `${Dup.FIELD_LABELS[f]}: ${v == null || v === '' ? '—' : v}`;
  });
  const tip = [c.binPath, c.path, c.seqs.length ? 'Sequences: ' + c.seqs.join(', ') : '', a.effectNames && a.effectNames.length ? 'Source effect chain: ' + a.effectNames.join(', ') : '']
    .filter(Boolean).join('\n');
  return `<div class="dCopy${kept ? ' kept' : ''}" data-g="${esc(g.key)}" data-id="${esc(c.id)}" title="${esc(tip)}">`
    + `<span class="dMark">${kept ? '✓' : '○'}</span><span class="dBin">${esc(c.binPath)}${c.name !== g.members[0].name ? ` <span class="dim">as "${esc(c.name)}"</span>` : ''}</span>`
    + `<span class="dim"> · ${esc(bits.join(' · '))}</span>`
    + (shown.length ? `<div class="dDiff">${esc(shown.join(' · '))}</div>` : '')
    + `</div>`;
}

function renderDupReport() {
  updateViewToggle();
  const r = lastDup;
  if (!r) return;
  const sumParts = [`${r.groups.length} duplicated file(s)`, `${r.sets.length} set(s)`];
  const drops = r.groups.flatMap((g) => g.members.filter((c) => c.id !== g.keep));
  const usedDrops = drops.filter((c) => c.uses > 0 || c.locked).length;
  if (drops.length) sumParts.push(`<span class="sumOk">${drops.length - usedDrops} can be removed</span>`);
  if (usedDrops) sumParts.push(`<span class="sumFail">${usedDrops} used in timelines</span>`);
  $('dSummary').innerHTML = '· ' + sumParts.join(' · ');
  if (!r.groups.length) { $('dReport').innerHTML = '<div class="empty">No file is imported more than once in this project.</div>'; return; }
  const compact = settings.compactReport;
  const parts = [];
  r.sets.forEach((s, si) => {
    const withDiff = [], same = [];
    for (const g of s.groups) {
      const keep = g.members.find((c) => c.id === g.keep) || g.members[0];
      const diffs = new Set();
      for (const c of g.members) if (c !== keep) Dup.diffFields(keep, c).forEach((f) => diffs.add(f));
      (diffs.size ? withDiff : same).push({ g, diffs: Array.from(diffs) });
    }
    const binsHtml = s.bins.map((b) => {
      const on = s.keepBin === b;
      const n = s.groups.filter((g) => g.members.some((c) => c.binPath === b)).length;
      return `<div class="dSetBin${on ? ' kept' : ''}" data-set="${si}" data-bin="${esc(b)}"><span class="dMark">${on ? '●' : '○'}</span>${esc(b)} <span class="dim">· ${n} file${n === 1 ? '' : 's'}${on ? ' · keeping these' : ''}</span></div>`;
    }).join('');
    const mixed = s.bins.length > 1 && !s.keepBin ? '<div class="dim dNote">Mixed: some files are kept from each bin (click a bin to keep all of its copies).</div>' : '';
    const head = `<div class="dSetHead">${s.groups.length} file${s.groups.length === 1 ? '' : 's'} ${s.bins.length > 1 ? `in ${s.bins.length} bins` : 'imported more than once in the same bin'}`
      + (withDiff.length ? ` · <span class="sumFail">${withDiff.length} differ</span>` : ' · <span class="dim">all identical</span>') + '</div>';
    const row = ({ g, diffs }) => {
      const name = g.members[0].name;
      if (compact) {
        const keep = g.members.find((c) => c.id === g.keep);
        return `<div class="cItem ${diffs.length ? 'fail' : ''}" title="${esc(g.members.map((c) => (c.id === g.keep ? '✓ ' : '  ') + c.binPath).join('\n'))}">${esc(name)}`
          + `${diffs.length ? ` <span class="dim">differs: ${esc(diffs.map((f) => Dup.FIELD_LABELS[f]).join(', '))}</span>` : ''}`
          + `${keep && s.bins.length > 1 && !s.keepBin ? ` <span class="dim">· keep ${esc(keep.binPath)}</span>` : ''}</div>`;
      }
      return `<div class="dRow"><div class="name">${esc(name)}${diffs.length ? ` <span class="dDiffNote">differs: ${esc(diffs.map((f) => Dup.FIELD_LABELS[f]).join(', '))}</span>` : ''}</div>`
        + g.members.map((c) => copyLine(c, g, diffs)).join('') + '</div>';
    };
    const open = dupOpen.has(s.key);
    const sameHtml = same.length
      ? (open || same.length <= 3 ? same.map(row).join('') : '')
        + (same.length > 3 ? `<div class="tool dToggle" data-set="${si}">${open ? 'Hide' : 'Show'} ${same.length} identical file${same.length === 1 ? '' : 's'} ${open ? '▾' : '▸'}</div>` : '')
      : '';
    parts.push(`<div class="dSet">${head}${binsHtml}${mixed}<div class="dRows">${withDiff.map(row).join('')}${sameHtml}</div></div>`);
  });
  $('dReport').innerHTML = parts.join('');
  $('dReport').querySelectorAll('.dSetBin').forEach((el) => el.addEventListener('click', () => {
    if (busy) return;
    const s = lastDup.sets[Number(el.getAttribute('data-set'))];
    Dup.chooseSetBin(s, el.getAttribute('data-bin'));
    for (const g of s.groups) dupChoices.set(g.key, g.keep);
    renderDupReport();
  }));
  $('dReport').querySelectorAll('.dCopy').forEach((el) => el.addEventListener('click', () => {
    if (busy) return;
    const g = lastDup.groups.find((x) => x.key === el.getAttribute('data-g'));
    if (!g) return;
    g.keep = el.getAttribute('data-id');
    dupChoices.set(g.key, g.keep);
    for (const s of lastDup.sets) if (s.groups.includes(g)) s.keepBin = Dup.setKeepBin(s);
    renderDupReport();
  }));
  $('dReport').querySelectorAll('.dToggle').forEach((el) => el.addEventListener('click', () => {
    const s = lastDup.sets[Number(el.getAttribute('data-set'))];
    if (dupOpen.has(s.key)) dupOpen.delete(s.key); else dupOpen.add(s.key);
    renderDupReport();
  }));
}

// One undoable step per phase; if the batch fails, retry one by one (REDFlipper's runPhase).
function dupPhase(project, label, entries, makeAction) {
  if (!entries.length) return [];
  const failed = [];
  let ok = false;
  try {
    project.lockedAccess(() => {
      ok = project.executeTransaction((ca) => { for (const e of entries) ca.addAction(makeAction(e)); }, `FileFixer: ${label}`);
    });
  } catch (e) { ok = false; }
  if (ok) return failed;
  for (const e of entries) {
    let one = false;
    try {
      project.lockedAccess(() => {
        one = project.executeTransaction((ca) => { ca.addAction(makeAction(e)); }, `FileFixer: ${label}`);
      });
    } catch (err) { one = false; }
    if (!one) failed.push(e);
  }
  return failed;
}

async function folderHasMedia(folder) {
  let list = [];
  try { list = await folder.getItems(); } catch (e) { return true; } // unknown: treat as not empty
  for (const it of list) {
    let sub = null, clip = null;
    try { clip = ppro.ClipProjectItem.cast(it); } catch (e) { /* */ }
    if (clip) return true;
    try { sub = ppro.FolderItem.cast(it); } catch (e) { /* */ }
    if (!sub) return true;
    if (await folderHasMedia(sub)) return true;
  }
  return false;
}

async function doDupMerge() {
  if (!lastDup || !lastDup.groups.length) { status('Press "Scan Project" first.'); return; }
  // Read the project again so the plan matches what is open now, then reapply the picks.
  const picks = new Map(lastDup.groups.map((g) => [g.key, g.keep]));
  const r = await dupRead(false);
  for (const g of r.groups) {
    const k = picks.get(g.key);
    g.keep = k && g.members.some((c) => c.id === k) ? k : Dup.pickKeep(g.members, settings.dupRule, r.typical);
  }
  const date = (() => { const d = new Date(); return `${d.getMonth() + 1}/${d.getDate()}`; })();
  const plan = Dup.planMerge(r.tree, r.groups, r.byId, {
    mergeBins: settings.dupMergeBins, removeEmpty: settings.dupRemoveEmpty, noteBins: settings.dupNoteBins, date,
  });
  log(`Plan: ${plan.removeItems} unused duplicate(s) to remove, ${plan.relinks.length} used in timelines (kept for the .prproj step), `
    + `${plan.ops.filter((o) => o.op === 'move').length} move(s), ${plan.ops.filter((o) => o.op === 'removeBin').length} bin(s) to remove, ${plan.notes.length} note bin(s).`);
  const project = r.project;
  const done = { removed: [], moved: 0, binsRemoved: [], notes: [], failed: [] };
  status('Merging…');
  progress(0.6);

  // 1. Unused duplicates. Checked again right before: never one that a sequence uses.
  const removals = plan.ops.filter((o) => o.op === 'removeItem').filter((o) => {
    const c = r.byId.get(o.id);
    if (!c || c.uses > 0 || c.locked) { log(`Kept ${o.name}: a timeline uses it.`); return false; }
    return true;
  });
  let f = dupPhase(project, 'Remove unused duplicates', removals, (o) => r.bins.get(o.binId).createRemoveItemAction(r.items.get(o.id)));
  for (const o of removals) if (!f.includes(o)) done.removed.push(o); else done.failed.push(`Could not remove ${o.name}`);
  progress(0.7);

  // 2. Combine same-name bins.
  const moves = plan.ops.filter((o) => o.op === 'move');
  const objOf = (o) => (o.kind === 'bin' ? r.bins.get(o.id) : r.items.get(o.id));
  f = dupPhase(project, 'Combine same-name bins', moves, (o) => r.bins.get(o.from).createMoveItemAction(objOf(o), r.bins.get(o.to)));
  done.moved = moves.length - f.length;
  for (const o of f) done.failed.push(`Could not move ${o.name || o.id}`);
  progress(0.8);

  // 3. Bins that were combined away or left empty. Each is checked for media right before.
  const binOps = [];
  for (const o of plan.ops.filter((x) => x.op === 'removeBin')) {
    const folder = r.bins.get(o.id);
    if (!folder) continue;
    if (await folderHasMedia(folder)) { log(`Kept bin ${o.path}: it still holds media.`); continue; }
    binOps.push(o);
  }
  f = dupPhase(project, 'Remove empty bins', binOps, (o) => r.bins.get(o.parentId).createRemoveItemAction(r.bins.get(o.id)));
  for (const o of binOps) if (!f.includes(o)) done.binsRemoved.push(o); else done.failed.push(`Could not remove bin ${o.path}`);
  progress(0.9);

  // 4. Note bins where duplicates were taken out.
  const notes = plan.ops.filter((o) => o.op === 'noteBin' && r.bins.get(o.parentId));
  f = dupPhase(project, 'Add merge notes', notes, (o) => r.bins.get(o.parentId).createBinAction(o.name, true));
  for (const o of notes) if (!f.includes(o)) done.notes.push(o); else done.failed.push(`Could not add note "${o.name}"`);
  if (done.notes.length) {
    // Colour them so they stand out (best effort).
    const label = (() => { try { return ppro.Constants.ProjectItemColorLabel.YELLOW; } catch (e) { return null; } })();
    if (label != null) {
      const found = [];
      for (const o of done.notes) {
        try {
          const list = await r.bins.get(o.parentId).getItems();
          const it = list.find((x) => x.name === o.name);
          if (it) found.push(it);
        } catch (e) { /* skip */ }
      }
      dupPhase(project, 'Colour merge notes', found, (it) => it.createSetColorLabelAction(label));
    }
  }

  for (const o of done.removed) log(`Removed unused duplicate ${o.name} (kept ${r.byId.get(o.keepId).binPath}).`);
  for (const o of done.binsRemoved) log(`Removed bin ${o.path} (${o.why === 'combined' ? 'combined into the bin with the same name' : 'left empty'}).`);
  for (const o of done.notes) log(`Added note bin "${o.name}".`);
  for (const x of done.failed) log(x);
  for (const x of plan.relinks) {
    const c = r.byId.get(x.dropId), k = r.byId.get(x.keepId);
    log(`Waiting for the .prproj relink step: ${c.name} in ${c.binPath} (${x.locked ? 'shares media with a merged or multicam clip' : `used ${x.uses}× in ${c.seqs.join(', ')}`}) → keep ${k.binPath}.`);
  }
  const doneText = `Done. ${done.removed.length} duplicate(s) removed, ${done.binsRemoved.length} bin(s) removed, ${done.moved} item(s) moved`
    + (plan.relinks.length ? `, ${plan.relinks.length} used in timelines left for the .prproj step` : '') + (done.failed.length ? `, ${done.failed.length} failed` : '') + '.';
  // Show what's left.
  const again = await dupRead(true);
  const sets = Dup.buildSets(again.groups, settings.dupRule, again.typical);
  for (const g of again.groups) { const k = picks.get(g.key); if (k && g.members.some((c) => c.id === k)) g.keep = k; }
  for (const s of sets) s.keepBin = Dup.setKeepBin(s);
  lastDup = Object.assign(again, { sets });
  renderDupReport();
  status(doneText);
  progress(1, true);
}

// Lists what Premiere's plugin API really offers on this machine (more than the published
// types sometimes), so we can spot a call that swaps a timeline clip's project item.
async function doDupProbe() {
  const names = (o) => {
    const out = new Set();
    let p = o;
    for (let d = 0; p && d < 6 && p !== Object.prototype; d++) {
      try { Object.getOwnPropertyNames(p).forEach((n) => { if (n !== 'constructor') out.add(n); }); } catch (e) { /* */ }
      try { p = Object.getPrototypeOf(p); } catch (e) { break; }
    }
    return Array.from(out).sort();
  };
  const hot = /replace|relink|swap|setproject|projectitem|master|source|consolidate|command|menu|execute/i;
  const dump = (label, o) => {
    if (!o) { log(`${label}: (not available)`); return; }
    const n = names(o);
    const h = n.filter((x) => hot.test(x));
    log(`${label} (${n.length}): ${n.join(', ')}`);
    if (h.length) log(`  ↳ worth a look: ${h.join(', ')}`);
  };
  dump('premierepro module', ppro);
  const project = await ppro.Project.getActiveProject();
  dump('Project', project);
  if (!project) return;
  const root = await project.getRootItem();
  dump('FolderItem (root)', root);
  const seq = await project.getActiveSequence().catch(() => null) || (await project.getSequences())[0];
  if (!seq) { log('Open a sequence with a clip in it to list timeline clip methods.'); return; }
  dump('Sequence', seq);
  try { dump('SequenceEditor', ppro.SequenceEditor.getEditor(seq)); } catch (e) { log('SequenceEditor: ' + e); }
  let ti = null;
  try {
    const vt = await seq.getVideoTrack(0);
    dump('VideoTrack', vt);
    ti = ((await vt.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [])[0];
  } catch (e) { log('VideoTrack: ' + e); }
  dump('VideoClipTrackItem', ti);
  if (ti) {
    const pi = await ti.getProjectItem().catch(() => null);
    dump('ProjectItem (of that clip)', pi);
    try { dump('ClipProjectItem', ppro.ClipProjectItem.cast(pi)); } catch (e) { /* */ }
  }
  try {
    const at = await seq.getAudioTrack(0);
    const ai = ((await at.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [])[0];
    dump('AudioClipTrackItem', ai);
  } catch (e) { /* */ }
  status('Listed the API in the log. Press Copy and paste it to Claude.');
}

// ---------------------------------------------------------------- wire up

$('addRootPick').addEventListener('click', async () => {
  try {
    const f = await uxp.storage.localFileSystem.getFolder();
    if (f && f.nativePath) addRoot(f.nativePath);
  } catch (e) { log('Folder picker failed: ' + e); }
});
$('addRootTyped').addEventListener('click', () => { addRoot($('rootInput').value); $('rootInput').value = ''; });
// Options: each checkbox maps to one setting. The value is read from the box after any click
// or change on it, and clicking the label toggles it and saves directly. (v0.4.6 relied on a
// synthetic 'change' event from label clicks, which UXP doesn't deliver, so label clicks
// changed the tick but not the setting.)
const OPTION_KEYS = { optNameOnly: 'allowUniqueNameOnly', optOverride: 'overrideCompat', optRemember: 'rememberMappings', optAutoGeneric: 'autoFixGeneric',
  dOptMergeBins: 'dupMergeBins', dOptRemoveEmpty: 'dupRemoveEmpty', dOptNotes: 'dupNoteBins' };
for (const [id, keyName] of Object.entries(OPTION_KEYS)) {
  const box = $(id);
  const apply = () => { if (settings[keyName] !== !!box.checked) { settings[keyName] = !!box.checked; save(); if (keyName === 'autoFixGeneric') renderAutoNote(); } };
  box.addEventListener('change', apply);
  box.addEventListener('click', () => setTimeout(apply, 0));
  const text = box.parentNode && box.parentNode.querySelector('.optText');
  if (text) text.addEventListener('click', () => { box.checked = !box.checked; apply(); });
}
$('forgetMappings').addEventListener('click', async () => {
  const info = await currentProjectInfo();
  if (!info) { log('No project open, so there are no mappings to forget.'); return; }
  saveProjectMappings(info, [], true);
  refreshMappingCount();
  log(`Forgot remembered mappings for ${info.name}.`);
});
// The open project can change while the panel stays open, so refresh the count when the
// pointer comes back to the panel.
document.body.addEventListener('mouseenter', () => { if (!busy) { refreshMappingCount(); intelCatchUp(); } });
$('scan').addEventListener('click', () => { progress(null); run(doScan, 'Scan Only'); });
$('viewToggle').addEventListener('click', () => {
  toggleReportView();
});
$('gViewToggle').addEventListener('click', () => toggleReportView());
$('dViewToggle').addEventListener('click', () => toggleReportView());
function toggleReportView() {
  settings.compactReport = !settings.compactReport;
  save();
  if (lastRendered) renderReport(lastRendered.clips, lastRendered.plan, lastRendered.results);
  else updateViewToggle();
  if (lastGeneric) renderGenericReport(lastGeneric.total, lastGeneric.notAtPath, lastGeneric.res, lastGeneric.fixMode);
  if (lastDup) renderDupReport();
}
// Copy Log, same approach as REDFlipper (needs the clipboard permission in the manifest).
$('logCopy').addEventListener('click', async () => {
  const text = $('log').textContent;
  try {
    if (navigator.clipboard.setContent) await navigator.clipboard.setContent({ 'text/plain': text });
    else await navigator.clipboard.writeText(text);
    status('Copied the log to the clipboard.');
  } catch (e) { status("Couldn't copy to the clipboard."); }
});
$('logClear').addEventListener('click', () => { $('log').textContent = ''; });

// Clicking an option's text toggles its checkbox too (the checkbox handles its own clicks).

// Grey note under "Automatically fix Generic Import Errors", linking to that tab.
function renderAutoNote() {
  const el = $('autoGenericNote');
  el.innerHTML = settings.autoFixGeneric
    ? 'Settings can be found in the <span class="link" data-goto="generic">Generic Import Error</span> tab.'
    : 'This can be run manually in the <span class="link" data-goto="generic">Generic Import Error</span> tab.';
  wireLinks(el);
}

// Advanced Options box (REDFlipper style); open or closed is remembered.
const ADV_KEY = 'fileFixer.advancedOpen';
const DADV_KEY = 'fileFixer.dupAdvancedOpen';
function setDupAdvanced(open) {
  $('dAdvanced').classList.toggle('hidden', !open);
  $('dAdvancedToggle').textContent = open ? 'Advanced Options ▾' : 'Advanced Options ▸';
  try { localStorage.setItem(DADV_KEY, open ? '1' : '0'); } catch (e) { /* not important */ }
}
$('dAdvancedToggle').addEventListener('click', () => setDupAdvanced($('dAdvanced').classList.contains('hidden')));
try { setDupAdvanced(localStorage.getItem(DADV_KEY) === '1'); } catch (e) { setDupAdvanced(false); }
function setAdvanced(open) {
  $('advanced').classList.toggle('hidden', !open);
  $('advancedToggle').textContent = open ? 'Advanced Options ▾' : 'Advanced Options ▸';
  try { localStorage.setItem(ADV_KEY, open ? '1' : '0'); } catch (e) { /* not important */ }
}
$('advancedToggle').addEventListener('click', () => setAdvanced($('advanced').classList.contains('hidden')));
try { setAdvanced(localStorage.getItem(ADV_KEY) === '1'); } catch (e) { setAdvanced(false); }

// Links between tabs: data-goto = a tab name, or "advanced" (Offline Media with Advanced Options open).
function goTo(where) {
  if (where === 'advanced') {
    showTab('offline');
    setAdvanced(true);
    try { $('advanced').scrollIntoView({ block: 'nearest' }); } catch (e) { /* fine without */ }
  } else showTab(where);
}
function wireLinks(root) {
  root.querySelectorAll('[data-goto]').forEach((l) => l.addEventListener('click', () => goTo(l.getAttribute('data-goto'))));
}

// Tabs. The last tab used is remembered.
const TAB_KEY = 'fileFixer.tab';
function showTab(page) {
  if (!document.getElementById('page-' + page)) page = 'offline';
  if (page === 'generic' && !busy) renderCacheRoots();
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.getAttribute('data-page') === page));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('hidden', p.id !== 'page-' + page));
  try { localStorage.setItem(TAB_KEY, page); } catch (e) { /* not important */ }
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.getAttribute('data-page'))));
try { showTab(localStorage.getItem(TAB_KEY) || 'offline'); } catch (e) { showTab('offline'); }
$('relinkAll').addEventListener('click', () => run(doRelinkAll, 'Scan & Link Media'));
$('stop').addEventListener('click', () => { stopRequested = true; status('Stopping…'); });
wireLinks($('page-generic'));
$('gFix').addEventListener('click', () => run(() => doGeneric(true), 'Scan & Fix Errors', GENERIC_UI));
$('gScan').addEventListener('click', () => run(() => doGeneric(false), 'Generic Import Error · Scan Only', GENERIC_UI));
$('gStop').addEventListener('click', () => { stopRequested = true; status('Stopping…'); });
$('dScan').addEventListener('click', () => run(doDupScan, 'Duplicate Media · Scan Project', DUP_UI));
$('dMerge').addEventListener('click', () => run(doDupMerge, `Duplicate Media · Merge Duplicates · combine bins: ${settings.dupMergeBins ? 'on' : 'off'} · remove empty bins: ${settings.dupRemoveEmpty ? 'on' : 'off'} · note bins: ${settings.dupNoteBins ? 'on' : 'off'}`, DUP_UI));
$('dStop').addEventListener('click', () => { stopRequested = true; status('Stopping…'); });
$('dProbe').addEventListener('click', () => run(doDupProbe, 'Duplicate Media · List Premiere API', DUP_UI));
(function wireRule() {
  const sel = $('dRule');
  sel.innerHTML = Object.entries(Dup.RULES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
  sel.value = Dup.RULES[settings.dupRule] ? settings.dupRule : 'usage';
  sel.addEventListener('change', () => {
    settings.dupRule = sel.value; save();
    // A new rule re-picks every file that wasn't picked by hand.
    if (lastDup && !busy) {
      dupChoices.clear();
      for (const g of lastDup.groups) g.keep = Dup.pickKeep(g.members, settings.dupRule, lastDup.typical);
      for (const s of lastDup.sets) s.keepBin = Dup.setKeepBin(s);
      renderDupReport();
    }
  });
})();
$('dLogCopy').addEventListener('click', async () => {
  const text = $('dLog').textContent;
  try {
    if (navigator.clipboard.setContent) await navigator.clipboard.setContent({ 'text/plain': text });
    else await navigator.clipboard.writeText(text);
    $('dStatus').textContent = 'Copied the log to the clipboard.';
  } catch (e) { $('dStatus').textContent = "Couldn't copy to the clipboard."; }
});
$('dLogClear').addEventListener('click', () => { $('dLog').textContent = ''; });
$('addCachePick').addEventListener('click', async () => {
  try {
    const f = await uxp.storage.localFileSystem.getFolder();
    if (f && f.nativePath) addCacheRoot(f.nativePath);
  } catch (e) { log('Folder picker failed: ' + e); }
});
$('addCacheTyped').addEventListener('click', () => { addCacheRoot($('cacheInput').value); $('cacheInput').value = ''; });
$('gLogCopy').addEventListener('click', async () => {
  const text = $('gLog').textContent;
  try {
    if (navigator.clipboard.setContent) await navigator.clipboard.setContent({ 'text/plain': text });
    else await navigator.clipboard.writeText(text);
    $('gStatus').textContent = 'Copied the log to the clipboard.';
  } catch (e) { $('gStatus').textContent = "Couldn't copy to the clipboard."; }
});
$('gLogClear').addEventListener('click', () => { $('gLog').textContent = ''; });

renderOptions();
renderRoots();
updateViewToggle();
// Premiere loads the panel's code once per session; closing and reopening the window does
// not reload it. So the check is tied to the panel being shown, not to the code loading.
let intelShowTimer = null;
function intelOnShow() {
  clearTimeout(intelShowTimer);
  intelShowTimer = setTimeout(() => detectIntel('panel opened'), 300);
}
try {
  uxp.entrypoints.setup({ panels: { filefixer: { show() { intelOnShow(); }, hide() {} } } });
} catch (e) { /* setup unavailable or already done; the events below still fire */ }
document.addEventListener('uxpcommand', (ev) => {
  if (ev && ev.commandId === 'uxpshowpanel') intelOnShow();
});
intelOnShow();
(async () => {
  try {
    const m = JSON.parse(await nodeFs.readFile('plugin:/manifest.json', { encoding: 'utf-8' }));
    if (m && m.version) { pluginVersion = m.version; $('version').textContent = `v${m.version}`; }
  } catch (e) { /* version label is optional */ }
})();
