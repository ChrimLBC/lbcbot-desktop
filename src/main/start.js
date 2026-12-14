'use strict';

/**
 * The entry point (package.json `main`): the app (index.js), unless a packaged Linux copy was started without Chromium's sandbox. That
 * start only explains why and links the .deb (sandboxNotice.js); index.js isn't loaded, so nothing it does runs unsandboxed.
 */
const { app, dialog, shell } = require('electron');
const { sandboxOff, showSandboxNotice, userNamespacesRestricted } = require('./sandboxNotice');

const off = sandboxOff({
    platform: process.platform,
    packaged: app.isPackaged,
    noSandbox: app.commandLine.hasSwitch('no-sandbox') || process.argv.includes('--no-sandbox'),
    appImage: !!process.env.APPIMAGE,
    restricted: process.platform === 'linux' && userNamespacesRestricted(),
});
if (off) showSandboxNotice(off, { app, dialog, shell });
else require('./index');
