/* A shortcut's keys, as pressed and as shown: the VTuber and Sound pages' recorders. */

/** A shortcut as the keyboard shows it: ⌃⇧1 on a Mac, Ctrl+Shift+1 elsewhere. */
export function prettyKeys(accel, mac = false) {
    if (!accel) return '';
    const names = mac
        ? { Control: '⌃', Ctrl: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Command: '⌘', Cmd: '⌘', Super: '⌘', Meta: '⌘' }
        : { Control: 'Ctrl', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Super: 'Win', Meta: 'Win', Command: 'Win' };
    const parts = accel.split('+').map((p) => names[p] || (/^num\d$/.test(p) ? `Num${p.slice(3)}` : p));
    return parts.join(mac ? '' : '+');
}

/** The key Electron names, from where it is on the keyboard (not what it types, which Shift changes). */
function keyOf(e) {
    const c = e.code || '';
    if (/^Digit\d$/.test(c)) return c.slice(5);
    if (/^Key[A-Z]$/.test(c)) return c.slice(3);
    if (/^F(?:[1-9]|1\d|2[0-4])$/.test(c)) return c;
    if (/^Numpad\d$/.test(c)) return `num${c.slice(6)}`;
    const named = {
        Space: 'Space', Tab: 'Tab', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End',
        PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
        Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`', Backslash: '\\',
    };
    return named[c] || '';
}

/**
 * What a key press says to a recorder: `{ cancel }` (Escape), `{ accel }` (the shortcut; '' from Backspace or Delete: none), or `{ hint }`,
 * the words to show while it isn't one yet.
 */
export function readKeys(e, mac = false) {
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push(mac ? 'Command' : 'Super');
    if (e.key === 'Escape' && !mods.length) return { cancel: true };
    if ((e.key === 'Backspace' || e.key === 'Delete') && !mods.length) return { accel: '' };
    const key = keyOf(e);
    if (!key) return { hint: mods.length ? `${prettyKeys(`${mods.join('+')}+X`, mac).slice(0, -1)}…` : 'Press keys' };
    if (!mods.some((m) => m !== 'Shift')) return { hint: mac ? 'Add ⌃ ⌥ or ⌘' : 'Add Ctrl or Alt' };
    return { accel: [...mods, key].join('+') };
}
