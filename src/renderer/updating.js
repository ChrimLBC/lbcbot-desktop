'use strict';

// The updating window's two states, read from its address: s=updating (v: the version going in) or s=fallback (v: the
// version opening instead, when the update didn't install). The bar keeps its space in both, so nothing moves.
(() => {
    const q = new URLSearchParams(window.location.search);
    const v = /^\d+\.\d+\.\d+$/.test(q.get('v') || '') ? q.get('v') : '';
    const fallback = q.get('s') === 'fallback';
    document.getElementById('upd-title').textContent = fallback ? `Opening LBCBot${v ? ` ${v}` : ''}` : 'Updating LBCBot';
    document.getElementById('upd-line').textContent = fallback
        ? 'Update later with Restart to update in Settings.'
        : `Installing version ${v || 'the new version'}…`;
    document.body.classList.toggle('upd--fallback', fallback);
})();
