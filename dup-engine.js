/* FileFixer duplicate engine (Duplicate Media tab). No Premiere/UXP code here, so it runs in
   Node tests too. main.js reads the project into plain objects and runs the plan this returns.

   Rules (Jacob, 2026-11-23):
   - Never delete clips from timelines. A duplicate that a sequence uses is never removed from
     the project here; it is only relinked by the .prproj step (timeline references rewritten).
   - Only the project changes, never files on disk.

   Shapes:
   bin  = { id, name, bins: [bin], clips: [clipId] }            (root has name '')
   clip = { id, name, path, binId, binPath, kind, attrs, uses, seqs, locked }
          attrs = { label, inV, outV, inA, outA, fps, par, lut, proxy, effects, effectNames,
                    markers, offline } (any may be missing)
          uses = timeline clips that use it, seqs = names of those sequences,
          locked = never remove (a subclip or merged clip shares its media) */
'use strict';

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}
function fileName(p) { return String(p || '').split(/[\\/]+/).filter(Boolean).pop() || ''; }
function baseName(p) { const n = fileName(p); const d = n.lastIndexOf('.'); return d > 0 ? n.slice(0, d) : n; }

const KINDS = {
  video: ['r3d', 'mov', 'mp4', 'mxf', 'm4v', 'avi', 'braw', 'mts', 'm2ts', 'mkv', 'webm', 'ari', 'crm', 'dng', 'mpg', 'mpeg', 'wmv', 'dv', '3gp', 'hevc', 'h264'],
  audio: ['wav', 'mp3', 'aif', 'aiff', 'm4a', 'aac', 'flac', 'ogg', 'bwf', 'wma'],
  image: ['jpg', 'jpeg', 'png', 'tif', 'tiff', 'psd', 'ai', 'gif', 'bmp', 'heic', 'exr', 'dpx', 'tga', 'webp', 'svg', 'eps'],
};
function kindOf(p) {
  const n = fileName(p).toLowerCase();
  const ext = n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : '';
  for (const k of Object.keys(KINDS)) if (KINDS[k].includes(ext)) return k;
  return 'other';
}

// Groups of 2+ clips that point to the same file (path compared case-insensitively, either
// slash). Members are in project order.
function groupDuplicates(clips) {
  const by = new Map();
  for (const c of clips) {
    if (!c.path) continue;
    const k = normPath(c.path);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(c);
  }
  const out = [];
  for (const [key, members] of by) if (members.length > 1) out.push({ key, path: members[0].path, members });
  return out;
}

// The most common value of each attribute per kind of file. Freshly imported items all look
// the same, so this stands in for "Premiere's default" (its label defaults aren't readable).
function mostCommon(values) {
  const n = new Map();
  for (const v of values) n.set(v, (n.get(v) || 0) + 1);
  let best, bestN = 0;
  for (const [v, c] of n) if (c > bestN) { best = v; bestN = c; }
  return best;
}
function typicalByKind(clips) {
  const by = {};
  for (const c of clips) (by[c.kind || 'other'] = by[c.kind || 'other'] || []).push(c);
  const out = {};
  for (const k of Object.keys(by)) {
    const a = by[k].map((c) => c.attrs || {});
    out[k] = {
      label: mostCommon(a.map((x) => x.label).filter((v) => v != null)),
      effects: mostCommon(a.map((x) => x.effects == null ? '' : x.effects)),
    };
  }
  return out;
}

const T0 = (v) => v == null || v === '' || v === '0' || v === 0;

// Signs that an item was changed after it was imported. Returns short phrases.
function editsOf(c, typical) {
  const a = c.attrs || {};
  const t = (typical && typical[c.kind || 'other']) || {};
  const out = [];
  if (a.label != null && t.label != null && a.label !== t.label) out.push('color label');
  if (a.effects && a.effects !== (t.effects || '')) out.push('source effects');
  if (!T0(a.inV) || !T0(a.inA)) out.push('in/out points');
  if (a.markers > 0) out.push(a.markers === 1 ? '1 marker' : `${a.markers} markers`);
  if (c.name && c.path && c.name !== fileName(c.path) && c.name !== baseName(c.path)) out.push('renamed');
  return out;
}

// Attributes that differ between two copies, as field names (see FIELD_LABELS).
const FIELDS = ['name', 'label', 'effects', 'inV', 'outV', 'inA', 'outA', 'fps', 'par', 'lut', 'proxy', 'markers', 'offline'];
const FIELD_LABELS = { name: 'name', label: 'color label', effects: 'source effects', inV: 'in point', outV: 'out point',
  inA: 'audio in point', outA: 'audio out point', fps: 'frame rate', par: 'pixel aspect', lut: 'input LUT', proxy: 'proxy',
  markers: 'markers', offline: 'offline' };
function diffFields(a, b) {
  const out = [];
  for (const f of FIELDS) {
    const va = f === 'name' ? a.name : (a.attrs || {})[f];
    const vb = f === 'name' ? b.name : (b.attrs || {})[f];
    if (va == null && vb == null) continue;
    if (String(va == null ? '' : va) !== String(vb == null ? '' : vb)) out.push(f);
  }
  return out;
}

// Which copy to keep by default. rule: 'usage' (used in more timeline clips), 'edited' (more
// changes after import), 'first' (first one found in the project).
const RULES = { usage: 'used in more timeline clips', edited: 'changed more after import', first: 'first one in the project' };
function pickKeep(members, rule, typical) {
  const score = (c) => {
    const u = c.uses || 0;
    const e = editsOf(c, typical).length;
    if (rule === 'first') return [0];
    if (rule === 'edited') return [e, u];
    return [u, e];
  };
  let best = members[0];
  for (const c of members.slice(1)) {
    const a = score(c), b = score(best);
    for (let i = 0; i < a.length; i++) {
      if (a[i] > b[i]) { best = c; break; }
      if (a[i] < b[i]) break;
    }
  }
  return best.id;
}

// Duplicates arrive in sets: an XML import brings a whole folder of copies. A set is every
// group whose copies sit in the same combination of bins, so a whole folder can be kept with
// one click. set.keepBin = the bin whose copies are kept (null = mixed, per-row picks).
function buildSets(groups, rule, typical) {
  const sets = new Map();
  for (const g of groups) {
    g.keep = pickKeep(g.members, rule, typical);
    const bins = Array.from(new Set(g.members.map((c) => c.binPath)));
    const key = bins.join('\n');
    if (!sets.has(key)) sets.set(key, { key, bins, groups: [] });
    sets.get(key).groups.push(g);
  }
  const out = Array.from(sets.values());
  for (const s of out) s.keepBin = setKeepBin(s);
  out.sort((a, b) => a.bins[0].localeCompare(b.bins[0]) || b.groups.length - a.groups.length);
  return out;
}
function setKeepBin(s) {
  if (s.bins.length < 2) return null;
  const kept = new Set(s.groups.map((g) => (g.members.find((c) => c.id === g.keep) || {}).binPath));
  return kept.size === 1 ? Array.from(kept)[0] : null;
}
// Keep the copies in one bin for a whole set. Groups with 2+ copies in that bin keep the first.
function chooseSetBin(s, binPath) {
  for (const g of s.groups) {
    const m = g.members.find((c) => c.binPath === binPath);
    if (m) g.keep = m.id;
  }
  s.keepBin = setKeepBin(s);
}

// ------------------------------------------------------------------ bin tree helpers

function cloneTree(b) { return { id: b.id, name: b.name, note: !!b.note, bins: b.bins.map(cloneTree), clips: b.clips.slice() }; }
function countAll(b) { return b.clips.length + b.bins.reduce((n, x) => n + 1 + countAll(x), 0); }
function isEmptyDeep(b) { return b.clips.length === 0 && b.bins.every(isEmptyDeep); }
function indexTree(root) {
  const bins = new Map(), parent = new Map(), path = new Map();
  (function walk(b, p, pth) {
    bins.set(b.id, b);
    if (p) parent.set(b.id, p);
    path.set(b.id, pth);
    for (const x of b.bins) walk(x, b, pth ? pth + '/' + x.name : x.name);
  })(root, null, '');
  return { bins, parent, path };
}
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Combine bins with the same name at the same level, recursively: two "0123" bins inside
// "00_Video" become one, and their own same-name sub-bins are combined too. The bin with the
// most in it stays; the others' contents move into it and they are removed. Mutates the tree.
function planBinMerges(root, ops) {
  const idx = indexTree(root);
  function mergeInto(target, src, srcParent) {
    for (const id of src.clips) { ops.push({ op: 'move', kind: 'clip', id, from: src.id, to: target.id }); target.clips.push(id); }
    src.clips = [];
    for (const sub of src.bins.slice()) {
      const clash = target.bins.find((t) => sameName(t.name, sub.name) && !t.note && !sub.note);
      if (clash) mergeInto(clash, sub, src);
      else { ops.push({ op: 'move', kind: 'bin', id: sub.id, name: sub.name, from: src.id, to: target.id }); target.bins.push(sub); }
    }
    src.bins = [];
    ops.push({ op: 'removeBin', id: src.id, parentId: srcParent.id, name: src.name, path: idx.path.get(src.id), why: 'combined', into: target.id });
  }
  (function visit(b) {
    const groups = new Map();
    for (const x of b.bins) {
      if (x.note) continue;
      const k = x.name.trim().toLowerCase();
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(x);
    }
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      let target = g[0];
      for (const x of g) if (countAll(x) > countAll(target)) target = x;
      for (const x of g) if (x !== target) { mergeInto(target, x, b); b.bins = b.bins.filter((y) => y !== x); }
    }
    for (const x of b.bins) visit(x);
  })(root);
}

// ------------------------------------------------------------------ merge plan

/* groups: from groupDuplicates, each with .keep set. opts: { mergeBins, removeEmpty, noteBins, date }.
   Returns { ops, removeItems, relinks, notes } where ops run in order:
     { op:'removeItem', id, binId, keepId }       unused duplicate taken out of the project
     { op:'move', kind, id, from, to }             bin combine
     { op:'removeBin', id, why:'combined'|'empty' }
     { op:'noteBin', parentId, name }
   relinks = duplicates that timelines use: [{ dropId, keepId, uses }]. They stay in the project
   until the .prproj step points their timeline clips at the kept copy. */
function planMerge(tree, groups, clipsById, opts) {
  opts = opts || {};
  const root = cloneTree(tree);
  const before = indexTree(root);
  const wasEmpty = new Set();
  for (const [id, b] of before.bins) if (isEmptyDeep(b)) wasEmpty.add(id);
  const ops = [];
  const relinks = [];
  const removedFrom = new Map(); // binId -> [kept bin paths]

  for (const g of groups) {
    const keep = clipsById.get(g.keep);
    for (const c of g.members) {
      if (c.id === g.keep) continue;
      if ((c.uses || 0) > 0 || c.locked) { relinks.push({ dropId: c.id, keepId: g.keep, uses: c.uses || 0, locked: !!c.locked }); continue; }
      ops.push({ op: 'removeItem', id: c.id, binId: c.binId, keepId: g.keep, name: c.name });
      const b = before.bins.get(c.binId);
      if (b) b.clips = b.clips.filter((x) => x !== c.id);
      if (!removedFrom.has(c.binId)) removedFrom.set(c.binId, []);
      removedFrom.get(c.binId).push(keep ? keep.binPath : '');
    }
  }
  const removeItems = ops.length;

  if (opts.mergeBins) planBinMerges(root, ops);

  // Bins left empty by the removals (not ones that were already empty). Only the topmost of a
  // chain of empty bins is removed; its sub-bins go with it.
  const notes = [];
  const after = indexTree(root);
  const goneByCombine = new Set(ops.filter((o) => o.op === 'removeBin').map((o) => o.id));
  const emptied = [];
  if (opts.removeEmpty) {
    (function visit(b) {
      for (const x of b.bins) {
        if (goneByCombine.has(x.id)) continue;
        if (!wasEmpty.has(x.id) && isEmptyDeep(x)) emptied.push(x);
        else visit(x);
      }
    })(root);
    for (const x of emptied) {
      const p = after.parent.get(x.id);
      ops.push({ op: 'removeBin', id: x.id, parentId: p ? p.id : root.id, name: x.name, path: after.path.get(x.id), why: 'empty' });
      if (p) p.bins = p.bins.filter((y) => y !== x);
    }
  }

  if (opts.noteBins && removedFrom.size) {
    const date = opts.date || '';
    const stamp = date ? ` (FileFixer ${date})` : ' (FileFixer)';
    const where = (paths) => {
      const top = mostCommon(paths.filter(Boolean)) || 'the project root';
      const others = new Set(paths.filter((p) => p && p !== top)).size;
      return top + (others ? ` and ${others} more` : '');
    };
    const removedIds = new Set(emptied.map((b) => b.id));
    // A removed (emptied) bin gets its note in the nearest bin that stays; a bin that stays
    // gets its note inside itself.
    const noteAt = new Map(); // parentId -> { names:[], paths:[] }
    const add = (parentId, label, paths) => {
      if (!noteAt.has(parentId)) noteAt.set(parentId, { labels: [], paths: [] });
      const n = noteAt.get(parentId);
      n.labels.push(label); n.paths.push(...paths);
    };
    const emptiedAncestor = (id) => {
      let cur = id, top = null;
      while (cur) { if (removedIds.has(cur)) top = cur; const p = after.parent.get(cur) || before.parent.get(cur); cur = p ? p.id : null; }
      return top;
    };
    for (const [binId, paths] of removedFrom) {
      const gone = emptiedAncestor(binId);
      if (gone) {
        const p = after.parent.get(gone) || before.parent.get(gone);
        add(p ? p.id : root.id, (before.bins.get(gone) || {}).name || '', paths);
      } else if (!goneByCombine.has(binId)) add(binId, '', paths);
    }
    for (const [parentId, n] of noteAt) {
      const labels = Array.from(new Set(n.labels.filter(Boolean)));
      const what = labels.length ? labels.join(', ') + (labels.length > 1 ? ' were' : ' was') : 'Duplicates were';
      const name = `→ ${what} merged into ${where(n.paths)}${stamp}`;
      ops.push({ op: 'noteBin', parentId, name });
      notes.push(name);
    }
  }
  return { ops, removeItems, relinks, notes };
}

const DupEngine = {
  normPath, fileName, baseName, kindOf, groupDuplicates, typicalByKind, editsOf, diffFields, FIELD_LABELS,
  RULES, pickKeep, buildSets, chooseSetBin, setKeepBin, planBinMerges, planMerge, indexTree, cloneTree, isEmptyDeep,
};
if (typeof module !== 'undefined' && module.exports) module.exports = DupEngine;
globalThis.DupEngine = DupEngine;
