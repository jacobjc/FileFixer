/*
 * FileFixer engine.
 *
 * Pure logic with no Premiere or UXP dependencies, so it can be unit tested in Node.
 * The file system is injected as an adapter:
 *   fs.exists(path)  -> Promise<boolean>
 *   fs.readdir(path) -> Promise<string[]>   (names only)
 *   fs.isDir(path)   -> Promise<boolean>
 *
 * Core idea: the first time a clip is found, the difference between its old path and
 * its new path gives a prefix mapping (old prefix -> new prefix). That mapping is
 * applied to every other offline clip with a cheap "does this file exist?" check
 * before any more searching happens. Search roots are crawled at most once, and the
 * crawl stops as soon as nothing is left to find.
 */
(function () {
'use strict';

// ---------------------------------------------------------------- path helpers

function parsePath(p) {
  const s = String(p || '');
  const lead = (s.match(/^[\\/]+/) || [''])[0];
  const segs = s.slice(lead.length).split(/[\\/]+/).filter(Boolean);
  const winStyle = /^[A-Za-z]:/.test(s.slice(lead.length)) || lead.length >= 2 || s.indexOf('\\') !== -1;
  return { lead: winStyle ? lead.replace(/\//g, '\\') : lead, segs, sep: winStyle ? '\\' : '/' };
}

function joinPath(parsed) {
  const body = parsed.segs.join(parsed.sep);
  // A bare drive ("E:") needs a trailing separator to mean the drive root.
  if (!parsed.lead && parsed.segs.length === 1 && /^[A-Za-z]:$/.test(parsed.segs[0])) return body + parsed.sep;
  return parsed.lead + body;
}

function joinChild(dir, name) {
  const p = parsePath(dir);
  return joinPath({ lead: p.lead, segs: p.segs.concat([name]), sep: p.sep });
}

const key = (s) => String(s).toLowerCase();

function baseName(p) {
  const segs = parsePath(p).segs;
  return segs.length ? segs[segs.length - 1] : '';
}

function normKey(p) {
  const x = parsePath(p);
  return key(x.lead.replace(/\//g, '\\') + x.segs.join('\\'));
}

// ---------------------------------------------------------------- mappings

/**
 * Compare an old path and the path where that file now lives. Matching trailing
 * segments are the shared part; what comes before them is the prefix that changed.
 * Returns null if the file names differ or nothing changed.
 */
function deriveMapping(oldPath, newPath) {
  const o = parsePath(oldPath);
  const n = parsePath(newPath);
  let k = 0;
  while (k < o.segs.length && k < n.segs.length &&
         key(o.segs[o.segs.length - 1 - k]) === key(n.segs[n.segs.length - 1 - k])) k++;
  if (k === 0) return null;
  const oldPrefix = { lead: o.lead, segs: o.segs.slice(0, o.segs.length - k), sep: o.sep };
  const newPrefix = { lead: n.lead, segs: n.segs.slice(0, n.segs.length - k), sep: n.sep };
  if (!oldPrefix.segs.length && !oldPrefix.lead) return null;
  const m = { from: joinPath(oldPrefix), to: joinPath(newPrefix), common: k };
  if (normKey(m.from) === normKey(m.to)) return null;
  return m;
}

/** Apply a mapping to a path, or return null if the path is not under mapping.from. */
function applyMapping(mapping, oldPath) {
  const f = parsePath(mapping.from);
  const o = parsePath(oldPath);
  if (key(f.lead.replace(/\//g, '\\')) !== key(o.lead.replace(/\//g, '\\'))) return null;
  if (f.segs.length >= o.segs.length) return null;
  for (let i = 0; i < f.segs.length; i++) if (key(f.segs[i]) !== key(o.segs[i])) return null;
  const t = parsePath(mapping.to);
  return joinPath({ lead: t.lead, segs: t.segs.concat(o.segs.slice(f.segs.length)), sep: t.sep });
}

function addMapping(list, m) {
  if (!m) return false;
  if (list.some((x) => normKey(x.from) === normKey(m.from) && normKey(x.to) === normKey(m.to))) return false;
  list.push({ from: m.from, to: m.to });
  // Most specific (longest) old prefix is tried first.
  list.sort((a, b) => parsePath(b.from).segs.length - parsePath(a.from).segs.length);
  return true;
}

/**
 * Cheap guesses tried before any crawl, using only the search roots:
 *  - root folder name appears in the old path ("...\Dropbox\Client\a.mp4" + root
 *    "C:\Users\Jacob\Dropbox" -> "C:\Users\Jacob\Dropbox\Client\a.mp4")
 *  - root is a drive ("F:\"): same path with the drive letter swapped
 */
function anchorGuesses(oldPath, roots) {
  const o = parsePath(oldPath);
  const out = [];
  for (const root of roots) {
    const r = parsePath(root);
    if (!r.segs.length) continue;
    // Root is a whole drive ("F:\" or "/Volumes/Name"): same path on that drive.
    if (volumeLen(r) && volumeLen(r) === r.segs.length) {
      const g = swapVolume(oldPath, root);
      if (g) out.push(g);
      continue;
    }
    const last = r.segs[r.segs.length - 1];
    for (let i = o.segs.length - 2; i >= 0; i--) {
      if (key(o.segs[i]) === key(last)) {
        out.push(joinPath({ lead: r.lead, segs: r.segs.concat(o.segs.slice(i + 1)), sep: r.sep }));
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- drives (Intelligent Search)

// How many leading segments name the drive: "G:" = 1, "/Volumes/Name" = 2, otherwise 0.
function volumeLen(parsed) {
  if (parsed.segs.length && /^[A-Za-z]:$/.test(parsed.segs[0])) return 1;
  if (parsed.lead === '/' && parsed.segs.length >= 2 && key(parsed.segs[0]) === 'volumes') return 2;
  return 0;
}

// The drive part of a path ("G:\", "/Volumes/RED_A"), or '' if it has none.
function oldVolume(p) {
  const o = parsePath(p);
  const n = volumeLen(o);
  return n ? joinPath({ lead: o.lead, segs: o.segs.slice(0, n), sep: o.sep }) : '';
}

// Same path, moved onto another drive root. Works across Windows and Mac paths.
function swapVolume(oldPath, driveRoot) {
  const o = parsePath(oldPath);
  const n = volumeLen(o);
  const r = parsePath(driveRoot);
  const rn = volumeLen(r);
  if (!n || !rn || rn !== r.segs.length || o.segs.length <= n) return null;
  if (normKey(oldVolume(oldPath)) === normKey(joinPath(r))) return null;
  return joinPath({ lead: r.lead, segs: r.segs.concat(o.segs.slice(n)), sep: r.sep });
}

// Places a missing file might be on driveRoot: the same path, then the same path with 1, 2, …
// leading folders dropped (the drive's contents were copied one level up). Always keeps the
// file and at least its own folder. Includes the old drive itself for the shortened paths.
function driveCandidates(oldPath, driveRoot) {
  const o = parsePath(oldPath);
  const n = volumeLen(o);
  const r = parsePath(driveRoot);
  const rn = volumeLen(r);
  if (!n || !rn || rn !== r.segs.length) return [];
  const out = [];
  const same = swapVolume(oldPath, driveRoot);
  if (same) out.push(same);
  for (let k = 1; n + k <= o.segs.length - 2; k++) {
    out.push(joinPath({ lead: r.lead, segs: r.segs.concat(o.segs.slice(n + k)), sep: r.sep }));
  }
  return out;
}

// Words too generic to say anything about a client or job.
const STOP_WORDS = new Set(('the and for with from project projects prproj edit edits editing final finals copy draft '
  + 'version untitled master main new old backup backups drive drives disk media footage raw video videos audio music '
  + 'sound sfx exports export proxy proxies premiere adobe data files file misc assets graphics gfx day days cut cuts '
  + 'rough fine temp test camera cam card cards shoot shoots selects stringout timeline sequence seq archive archives '
  + 'external portable storage volume users program windows system recovery library applications dropbox onedrive '
  + 'documents desktop downloads pictures photos images').split(' '));

// Name -> lowercase word tokens. Numbers split words and are dropped (dates and years are
// in every drive name). Short and generic words are dropped too.
function nameTokens(s) {
  const out = String(s || '').replace(/\.prproj$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    .split(/[^a-z\u00c0-\u024f]+/).filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  return Array.from(new Set(out));
}

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Similar enough: same word, one inside the other (4+ letters), or a typo apart
// ("marathion" ~ "marathon").
function tokensSimilar(a, b) {
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  if (min >= 4 && (a.indexOf(b) !== -1 || b.indexOf(a) !== -1)) return true;
  const d = editDistance(a, b);
  return (min >= 5 && d <= 1) || (min >= 8 && d <= 2);
}

/**
 * drives: [{ root, names: [volume name or top-level folder names] }]
 * returns [{ root, word, name }] for drives with a name that shares a word with the project name.
 */
function matchDrivesByName(projectName, drives) {
  const want = nameTokens(projectName);
  const out = [];
  if (!want.length) return out;
  const hitIn = (name) => {
    for (const t of nameTokens(name)) {
      const w = want.find((x) => tokensSimilar(x, t));
      if (w) return w;
    }
    return null;
  };
  for (const d of drives) {
    // The drive's own name (label) first, then its folder names.
    let hit = null;
    if (d.label) { const w = hitIn(d.label); if (w) hit = { root: d.root, word: w, name: d.label, kind: 'drive' }; }
    for (const name of hit ? [] : (d.names || [])) {
      const w = hitIn(name);
      if (w) { hit = { root: d.root, word: w, name, kind: 'folder' }; break; }
    }
    if (hit) out.push(hit);
  }
  return out;
}

/**
 * For each drive the offline clips used to live on, take one clip that is missing and check
 * whether the same path exists on any attached drive. Tries up to maxSamples clips per old
 * drive in case the first one was deleted.
 * returns [{ root, from, sample, path }]
 */
async function probeDrives(oldPaths, driveRoots, exists, maxSamples, report) {
  maxSamples = maxSamples || 3;
  report = report || [];
  const groups = new Map();
  for (const p of oldPaths) {
    const v = oldVolume(p);
    if (!v) continue;
    const k = normKey(v);
    if (!groups.has(k)) groups.set(k, { vol: v, paths: [] });
    groups.get(k).paths.push(p);
  }
  const out = [];
  for (const g of groups.values()) {
    let tried = 0;
    let stillThere = 0;
    let found = false;
    for (const p of g.paths) {
      if (tried >= maxSamples) break;
      tried++;
      if (await exists(p)) {
        // Still where it was: that drive is attached and belongs to this project, so list it.
        stillThere++;
        if (!out.some((x) => normKey(x.root) === normKey(g.vol))) {
          out.push({ root: g.vol, from: g.vol, sample: baseName(p), path: p, same: true });
        }
        continue; // keep sampling: other clips from this drive may have moved elsewhere
      }
      for (const d of driveRoots) {
        let cand = null;
        for (const c of driveCandidates(p, d)) { if (await exists(c)) { cand = c; break; } }
        if (cand) {
          if (!out.some((x) => normKey(x.root) === normKey(d) && normKey(x.from) === normKey(g.vol))) {
            out.push({ root: d, from: g.vol, sample: baseName(p), path: cand });
          }
          found = true;
        }
      }
      if (found) break;
    }
    report.push({ from: g.vol, clips: g.paths.length, tried, stillThere, found });
  }
  return out;
}

// ---------------------------------------------------------------- crawl

const DEFAULT_SKIP_DIRS = [
  '$recycle.bin', 'system volume information', '.dropbox.cache', '.dropbox', 'windows',
  'program files', 'program files (x86)', 'programdata', 'appdata', 'node_modules', '.git',
  'media cache files', 'media cache', 'peak files', 'adobe premiere pro auto-save',
  'adobe premiere pro video previews', 'adobe premiere pro audio previews', '.trashes',
  '.spotlight-v100', '.fseventsd',
];

// Names like "clip.mp4" or "audio.wav" are almost certainly files, so we skip the
// stat call that would otherwise be needed to tell files and folders apart.
function looksLikeFile(name) {
  return /\.[A-Za-z0-9]{1,5}$/.test(name) && !/\.\d+$/.test(name);
}

/**
 * Walk the roots in order and call onHit(fullPath) for every file whose name is in
 * `wanted` (a live Set of lower-cased names). Stops when `wanted` is empty or
 * shouldStop() returns true.
 */
async function crawl(roots, wanted, fs, opts) {
  const skip = new Set((opts.skipDirs || DEFAULT_SKIP_DIRS).map(key));
  const visited = new Set();
  let dirs = 0;
  for (const root of roots) {
    const stack = [root];
    while (stack.length) {
      if (!wanted.size || (opts.shouldStop && opts.shouldStop())) return { dirs, stopped: !!wanted.size };
      const dir = stack.pop();
      const dk = normKey(dir);
      if (visited.has(dk)) continue;
      visited.add(dk);
      let names;
      try { names = await fs.readdir(dir); } catch (e) { continue; }
      dirs++;
      if (opts.onProgress && dirs % 50 === 0) opts.onProgress({ dirs, dir });
      const toStat = [];
      for (const name of names) {
        const full = joinChild(dir, name);
        if (wanted.has(key(name))) { await opts.onHit(full); if (!wanted.size) return { dirs, stopped: false }; continue; }
        if (skip.has(key(name)) || looksLikeFile(name) || name.startsWith('.')) continue;
        toStat.push(full);
      }
      const flags = await Promise.all(toStat.map((p) => fs.isDir(p).catch(() => false)));
      // Push in reverse so folders are visited in listing order.
      for (let i = toStat.length - 1; i >= 0; i--) if (flags[i]) stack.push(toStat[i]);
    }
  }
  return { dirs, stopped: false };
}

// ---------------------------------------------------------------- planner

/**
 * clips:  [{ id, name, oldPath }]
 * opts:   { roots, savedMappings, fs, log, shouldStop, onProgress, skipDirs,
 *           allowUniqueNameOnly (default true), minCommonSegments (default 2) }
 * returns { matches: [{id, newPath, how}], unresolved: [{id, reason, candidates}],
 *           mappings, stats }
 */
async function planRelinks(clips, opts) {
  const fs = opts.fs;
  const log = opts.log || (() => {});
  const roots = (opts.roots || []).filter(Boolean);
  const minCommon = opts.minCommonSegments || 2;
  const allowUnique = opts.allowUniqueNameOnly !== false;
  const mappings = [];
  (opts.savedMappings || []).forEach((m) => addMapping(mappings, m));

  const stats = { existsChecks: 0, dirsCrawled: 0, fromSaved: 0, fromMapping: 0, fromGuess: 0, fromSearch: 0, fromNameOnly: 0, atOldPath: 0 };
  const pending = new Map();
  const matches = [];
  const unresolved = [];
  const existsCache = new Map();
  const exists = async (p) => {
    const k = normKey(p);
    if (existsCache.has(k)) return existsCache.get(k);
    stats.existsChecks++;
    const v = await fs.exists(p).catch(() => false);
    existsCache.set(k, v);
    return v;
  };

  for (const c of clips) {
    if (!c.oldPath) unresolved.push({ id: c.id, reason: 'Premiere has no stored file path for this clip' });
    else pending.set(c.id, c);
  }
  const savedCount = mappings.length;

  const resolve = (c, newPath, how) => {
    pending.delete(c.id);
    matches.push({ id: c.id, oldPath: c.oldPath, newPath, how });
    if (opts.onMatched) opts.onMatched(matches.length, clips.length);
  };

  // Try every known mapping on every pending clip. Repeats until nothing new resolves.
  const applyAll = async (label) => {
    let total = 0;
    for (;;) {
      let n = 0;
      for (const c of Array.from(pending.values())) {
        for (let i = 0; i < mappings.length; i++) {
          const cand = applyMapping(mappings[i], c.oldPath);
          if (cand && await exists(cand)) {
            const isSaved = label === 'saved' && i < savedCount;
            resolve(c, cand, `mapping ${mappings[i].from} -> ${mappings[i].to}`);
            if (isSaved) stats.fromSaved++; else stats.fromMapping++;
            n++;
            break;
          }
        }
      }
      total += n;
      if (!n) return total;
    }
  };

  // Several project items can point at the same file (imported twice, or a copy in another
  // bin). Whatever answer one of them gets, the others get too.
  const resolveSamePath = (c, newPath, how) => {
    for (const x of Array.from(pending.values())) {
      if (normKey(x.oldPath) === normKey(c.oldPath)) resolve(x, newPath, x.id === c.id ? how : how + ' (same file as another clip)');
    }
  };

  const learn = async (c, newPath, how) => {
    resolveSamePath(c, newPath, how);
    const m = deriveMapping(c.oldPath, newPath);
    if (addMapping(mappings, m)) {
      log(`Learned ${m.from}  ->  ${m.to}`);
      const n = await applyAll('learned');
      if (n) log(`  that mapping relinked ${n} more clip(s) without searching`);
    }
  };

  // 0. The file is still where Premiere expects it, but Premiere has it offline anyway (the
  //    drive was plugged in after the project opened, or a stale media cache). Relinking to
  //    the same path is what Premiere's own Link Media does in that case.
  for (const c of Array.from(pending.values())) {
    if (!pending.has(c.id)) continue;
    if (await exists(c.oldPath)) {
      const before = pending.size;
      resolveSamePath(c, c.oldPath, 'file is still at its original path');
      stats.atOldPath += before - pending.size;
    }
    if (opts.shouldStop && opts.shouldStop()) break;
  }
  if (stats.atOldPath) log(`${stats.atOldPath} clip(s) are offline although their file is still at the original path; reconnecting them`);

  // 1. Mappings remembered from earlier runs.
  if (mappings.length && pending.size) {
    const n = await applyAll('saved');
    if (n) log(`${n} clip(s) found with remembered mappings`);
  }

  // 2. Guesses from the search roots (drive letter swap, Dropbox folder anchor).
  for (const c of Array.from(pending.values())) {
    if (!pending.has(c.id)) continue;
    for (const g of anchorGuesses(c.oldPath, roots.concat(opts.guessRoots || []))) {
      if (await exists(g)) { stats.fromGuess++; await learn(c, g, 'search-root guess'); break; }
    }
    if (opts.shouldStop && opts.shouldStop()) break;
  }

  // 3. One crawl of the roots, looking only for the names still missing.
  const tentative = new Map(); // id -> [paths]
  if (pending.size && roots.length && !(opts.shouldStop && opts.shouldStop())) {
    const byName = new Map();
    for (const c of pending.values()) {
      const k = key(baseName(c.oldPath));
      if (!byName.has(k)) byName.set(k, new Set());
      byName.get(k).add(c.id);
    }
    const wanted = new Set(byName.keys());
    const refreshWanted = () => {
      for (const [k, ids] of byName) {
        for (const id of Array.from(ids)) if (!pending.has(id)) ids.delete(id);
        if (!ids.size) { byName.delete(k); wanted.delete(k); }
      }
    };
    log(`Searching ${roots.length} root(s) for ${pending.size} clip(s)...`);
    const res = await crawl(roots, wanted, fs, {
      skipDirs: opts.skipDirs,
      shouldStop: opts.shouldStop,
      onProgress: opts.onProgress,
      onHit: async (full) => {
        const ids = byName.get(key(baseName(full)));
        if (!ids) return;
        for (const id of Array.from(ids)) {
          const c = pending.get(id);
          if (!c) continue;
          const m = deriveMapping(c.oldPath, full);
          if (m && m.common >= minCommon) {
            stats.fromSearch++;
            await learn(c, full, 'found by search');
          } else {
            if (!tentative.has(id)) tentative.set(id, []);
            const list = tentative.get(id);
            if (!list.some((p) => normKey(p) === normKey(full))) list.push(full);
          }
        }
        refreshWanted();
      },
    });
    stats.dirsCrawled = res.dirs;
    if (res.stopped) log('Search stopped early.');
  }

  // 4. Filename-only matches: the folder around the file is different. Only used when
  //    exactly one file with that name was found, since camera names like C0001.MP4 repeat.
  for (const c of Array.from(pending.values())) {
    const cands = tentative.get(c.id) || [];
    if (!pending.has(c.id)) continue;
    // Count different files, not project items: two items pointing at the same old path
    // are one file and don't make the name ambiguous.
    const sameName = new Set(Array.from(pending.values())
      .filter((x) => key(baseName(x.oldPath)) === key(baseName(c.oldPath)))
      .map((x) => normKey(x.oldPath))).size;
    if (cands.length === 1 && allowUnique && sameName === 1) {
      stats.fromNameOnly++;
      await learn(c, cands[0], 'file name only (folders differ)');
    }
  }

  for (const c of pending.values()) {
    const cands = tentative.get(c.id) || [];
    unresolved.push({
      id: c.id,
      reason: cands.length > 1 ? `${cands.length} files share this name, so it was not relinked automatically`
        : cands.length === 1 && !allowUnique ? 'only a file-name match was found (filename-only relinking is off)'
        : cands.length === 1 ? 'only a file-name match was found, and offline clips in other folders share this name'
        : 'not found in the search roots',
      candidates: cands,
    });
  }

  return { matches, unresolved, mappings, stats };
}

const api = { parsePath, joinPath, deriveMapping, applyMapping, addMapping, anchorGuesses, crawl, planRelinks, looksLikeFile, DEFAULT_SKIP_DIRS, baseName,
  volumeLen, oldVolume, swapVolume, driveCandidates, nameTokens, tokensSimilar, matchDrivesByName, probeDrives };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.RelinkEngine = api;
})();
