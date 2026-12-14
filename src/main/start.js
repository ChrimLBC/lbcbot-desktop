'use strict';

/**
 * The entry point (package.json `main`): the app (index.js), unless a packaged Linux copy was started without Chromium's sandbox. That
 * start only explains why and links the .deb (sandboxNotice.js); index.js isn't loaded, so nothing it does runs unsandboxed.
 */
const { app, dialog, shell } = require('electron');
const { sandboxOff, showSandboxNotice, userNamespacesRestricted, startedWithoutSandbox } = require('./sandboxNotice');

const off = sandboxOff({
    platform: process.platform,
    packaged: app.isPackaged,
    noSandbox: startedWithoutSandbox({ hasSwitch: (s) => app.commandLine.hasSwitch(s), argv: process.argv, env: process.env }),
    appImage: !!process.env.APPIMAGE,
    restricted: process.platform === 'linux' && userNamespacesRestricted(),
});
if (off) showSandboxNotice(off, { app, dialog, shell });
else require('./index');
