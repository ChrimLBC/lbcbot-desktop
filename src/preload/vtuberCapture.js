'use strict';

const { ipcRenderer } = require('electron');

/**
 * The capture window's preload (main/vtuberCapture.js): it exposes nothing. Main hands the page one MessagePort, once, and the page's frames
 * go to main through it alone; the port reaches the page by a window message (Electron's pattern under contextIsolation).
 */
ipcRenderer.once('vtuber-capture-port', (event) => {
    if (event.ports && event.ports.length === 1) window.postMessage('vtuber-capture-port', '*', event.ports);
});
