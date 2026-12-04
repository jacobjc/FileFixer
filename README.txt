FileFixer - Premiere Pro panel
================================

INSTALL / UPDATE (close Premiere first), in PowerShell:
  $upia = "C:\Program Files\Common Files\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe"
  & $upia /remove "FileFixer"
  & $upia /install "C:\Users\Jacob\Videos\Plugins\FileFixer\FileFixer.ccx"
Then in Premiere: Window > UXP Plugins > FileFixer.
(The /remove line errors harmlessly the first time, when it isn't installed yet.)

USE
- Tabs along the top: Offline Media (below), Generic Import Error (see GENERIC IMPORT ERROR)
  and Duplicate Media (paused, shows Coming soon).
- Add search roots: Dropbox folder(s), each external drive (E:\, F:\), archive folders.
  They are searched in the order listed, so put the most likely places first.
  Roots that aren't plugged in show in orange and are skipped.
- Intelligent Search (on by default) sits in the root list and can be moved up or down
  like a root. The drives it matched are listed under it with the reason in grey. It checks when the panel opens,
  when a project is opened and when you switch it on. Press ↻ or "Check again" after
  plugging in a drive. Scan & Link Media uses the list exactly as shown.
  It adds attached drives you haven't listed as roots:
  * Drives the project already uses: any drive with linked clips from this project.
  * Quick probe: for each drive the offline clips used to be on, one missing clip's
    path is checked. If it's still there, that drive is listed. If not, every attached
    drive is checked and a drive that has it is listed (G:\ -> K:\).
  * Name match: a drive whose name shares a word with the .prproj name, numbers ignored
    ("2026_MARATHION_INDIE" matches a drive "MARATHON_2026"). On a Mac it checks the drive
    name and the folder names at the top of the drive. On Windows a plugin can't read
    drive names, so it checks the folder names at the top of each drive and one level
    down instead.
  Grey text next to each drive says why it's listed (hover it for the details):
  Matched via known file path / known file path (moved folder) / known file path (from
  different drive) / online project files / folder name / drive name.
  The system drive (C:) is never listed or searched. Add folders on it, like Dropbox,
  as search roots. Files still at their original path on C: are reconnected anyway.
- Scan & Link Media: finds every offline clip in the open project, works out where
  each file moved, relinks it, and reports anything it couldn't find.
- Scan Only: just lists what's offline, changes nothing.
- Report: the link after the summary switches between Detailed view and Compact view
  (file names only; hover a name for its paths). Your choice is remembered.
- Stop: cancels a long search.
Relinking through the API can't be undone with Ctrl+Z. Save a copy of the project
before the first few runs.

HOW IT FINDS FILES (fastest first)
0. Still there. If the file is still at the exact path Premiere has stored (the drive
   was plugged in after the project opened), it's simply reconnected. If Premiere
   still shows it offline after that, the report says so; that usually means a stale
   media cache.
1. Remembered mappings for this project. When a run learns that D:\ is now F:\, or that
   C:\Users\Laptop\Dropbox is now C:\Users\Jacob\Dropbox, the project keeps that for next time.
2. Quick guesses from the roots: swap the drive letter (root F:\), or line a Dropbox
   root up with the ...\Dropbox\... part of the old path.
3. One search of the roots, for the missing file names only. The first hit is compared
   with its old path from the end, which gives "old prefix -> new prefix". That is
   applied to every other offline clip (checking each file exists) before searching
   on, and the search stops as soon as nothing is left to find.
   Several project items that point to the same file are relinked together.
4. A file counts as found when its name and at least its parent folder match. If only
   the name matches, it's used only when exactly one file has that name (option).
   Repeating camera names like C0001.MP4 are never guessed: the report shows a button
   per candidate, and picking one also teaches its mapping to the rest.

OPTIONS (Offline Media > Advanced Options, next to the Scan buttons)
- Name-only matches: on by default, only ever for a unique file name.
- Skip Premiere's compatibility check: only if Premiere refuses a file you know is right.
- Remember mappings: learned mappings are saved per project (.prproj), so one project's
  drive letters never affect another. A project is recognised by its internal ID, so it
  still finds its mappings after you move the .prproj or open it on another computer.
  "Forget this project's mappings" clears only the open project's list.
  Search roots and the other options are shared by all projects on this computer.
- Automatically fix Generic Import Errors (on): after Scan & Link Media, any clip Premiere
  refused although its file is right there is checked for a cached import failure, which is
  moved aside, and the clip is relinked again. Off: run it by hand in the Generic Import
  Error tab.

GENERIC IMPORT ERROR
"The importer reported a generic error" for a file that plainly exists: Premiere once failed
to open that file and saved the failure in a tiny import record
("<file name>-<code>.ims", about 200 bytes) in Media Cache Files. It reuses that record
every time and never tries the file again. The record is tied to the file's location,
which is why the same file links fine from a renamed folder.
- Scan Only lists the offline clips (still at their original path) that have a failed
  import record. Other clips aren't listed.
- Scan & Fix Errors moves those records into "FileFixer Removed Records\<date_time>" next to
  the cache folder (never deleted) and relinks each clip to the same path. No restart needed.
- Media Cache locations: Premiere's default folder (%AppData%\Adobe\Common\Media Cache Files,
  where these records were found even with the cache set elsewhere) plus any folders you add.
  Panels can't read the Media Cache folder set in Premiere's settings (it's kept in the
  Windows registry), so add that folder yourself if you use one. It's remembered.
- Report: only clips with a failed import record are listed. Detailed view / Compact view
  works the same as on Offline Media, and the choice applies to both tabs.
- Only failure records are moved. Normal records and other cache files are left alone.

DUPLICATE MEDIA (paused since v0.7.1; this is how it will work)
Finds media imported more than once anywhere in the project (same file path), for example
after importing an XML. Only the project changes: no file on disk is touched, and no clip is
ever deleted from a timeline.
- Scan Project: lists the duplicates in sets. A set is every file whose copies sit in the same
  bins (00_Video/0123 vs Imported XML/00_Video/0123), so a whole folder is picked with one click
  on its bin. Click a single copy to keep that one instead. Under each file: where each copy is,
  how many timeline clips use it, and what was changed after import (color label, source
  effects, in/out points, markers, renamed). Attributes that differ between copies are orange.
  Identical files are folded away ("Show N identical files").
- Merge Duplicates: copies that no sequence uses are removed from the project (one Ctrl+Z
  undoes each step). Copies that sequences DO use are kept for now and listed in the log:
  Premiere's plugin API can't point a timeline clip at another project item, so those wait
  for the .prproj relink step (next version), which writes a merged copy of the project.
- Advanced Options:
  * Keep by default the copy used in more timeline clips / changed more after import / first
    one in the project. Your clicks win over this.
  * Combine bins with the same name at the same level (and their sub-bins).
  * Remove bins that the merge leaves empty (bins that were already empty stay).
  * Leave a note bin ("→ 0123 was merged into …", yellow) where duplicates were taken out.
  * "List Premiere's plugin API in the log": for Claude, to look for a hidden call that could
    swap a timeline clip's media. Open a sequence with a clip first, then Copy the log.

THINGS TO KNOW
- Dropbox online-only files are found fine; Premiere opening them makes Dropbox download them.
- If relinked clips show as "pending", save, close and reopen the project.
- After Effects comps (Dynamic Link) that went offline after you saved the .aep are
  reconnected with up to three tries (refresh, relink, relink with the check skipped); the log
  shows each try. If all three fail, use Premiere's Link Media for that comp.
