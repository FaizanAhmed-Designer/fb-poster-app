// The desktop app's storage: a directory on this machine. This module adds nothing to how
// uploads work today - it is the same rules reached through the interface the hosted
// storage also answers, so the routes that take a video in have one path to write.
//
// The one rule that is not cosmetic is the boundary: a file outside the upload root is
// either the user's own folder (never delete it here - queueCleanup owns that decision) or
// something that has no business being deleted by a web request at all.

const fs = require('fs');
const path = require('path');

function inside(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t.startsWith(r + path.sep);
}

function localStorage({ uploadRoot, f = fs }) {
  const root = String(uploadRoot || '');
  return {
    kind: 'local',
    uploadRoot: root,

    // The bytes are already where they live: multer wrote them into the upload root and the
    // queue row points at that path. Answering with the path keeps one shape of return
    // value for both storages.
    async upload(filePath) {
      const p = String(filePath || '');
      if (!p) throw new Error('local upload needs a file path');
      return { ref: p, url: '', bytes: Number(f.statSync(p).size) };
    },

    // Returns whether anything was removed. A row that points outside the root is left
    // standing; the caller decides whether the user's own file should go.
    async delete(ref) {
      const p = String(ref || '');
      if (!p || !inside(root, p)) return { removed: false, reason: 'outside the upload folder' };
      try { f.unlinkSync(p); return { removed: true }; }
      catch (e) {
        if (e && e.code === 'ENOENT') return { removed: false, reason: 'already gone' };
        throw e;
      }
    },

    // A local asset has no public URL. The app serves it itself at /uploads/<id>, which is
    // the route that keeps previews working without a path ever leaving the machine.
    getUrl() { return ''; },
  };
}

module.exports = { localStorage, inside };
