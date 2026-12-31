'use strict';

// A socket the proxy closes with 4403 (its sign-in was ended) comes back with a token asked for anew, never the one in
// hand; when that is refused, the app is signed out and stops trying. The proxy and the API are played here, on 127.0.0.1.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const { WebSocketServer } = require('ws');

let apiUrl;
let credential;
const storeStub = {
    endpoints: () => ({ apiUrl }),
    activeAccountId: () => 'A',
    getCredential: () => credential,
    signOutAccount: () => { credential = null; },
    updateAccount: () => {},
    accounts: () => [],
};
const load = Module._load;
Module._load = function (request, parent, ...rest) {
    if (request === 'electron') return { shell: {} };
    if (request === './store' && parent && parent.filename === path.join(__dirname, '..', 'src', 'main', 'lbcbot.js')) return storeStub;
    return load.call(this, request, parent, ...rest);
};
let LbcBot;
try {
    ({ LbcBot } = require('../src/main/lbcbot'));
} finally {
    Module._load = load;
}

test('4403: a new token before the next connection; refused, it signs out and stops', { timeout: 20_000 }, async (t) => {
    credential = 'cred';
    let traded = 0;
    let refuse = false;
    const server = http.createServer((request, response) => {
        if (refuse) return response.writeHead(401).end();
        traded += 1;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ accessToken: `jwt-${traded}`, expiresIn: 3600, userId: 'A' }));
    });
    const waiting = [];
    const arrived = [];
    const connected = () => new Promise((resolve) => (arrived.length ? resolve(arrived.shift()) : waiting.push(resolve)));
    let sockets = 0;
    new WebSocketServer({ server, handleProtocols: () => 'v12.stomp' }).on('connection', (socket) => {
        sockets += 1;
        socket.on('message', (data) => {
            const frame = String(data);
            if (!frame.startsWith('CONNECT') && !frame.startsWith('STOMP')) return;
            socket.send('CONNECTED\nversion:1.2\nheart-beat:0,0\n\n\0');
            const seen = { token: /Authorization:Bearer (\S+)/.exec(frame)[1], socket };
            if (waiting.length) waiting.shift()(seen); else arrived.push(seen);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    apiUrl = `http://127.0.0.1:${server.address().port}`;

    const lines = [];
    let told;
    const refused = new Promise((resolve) => { told = resolve; });
    const bot = new LbcBot({ onLog: (line) => lines.push(line), onRefused: () => told() });
    t.after(() => {
        bot.stopDeviceControl();
        server.closeAllConnections();
        server.close();
    });

    await bot.startDeviceControl(() => {});
    bot.stompClient.reconnectDelay = 50;
    const first = await connected();
    assert.equal(first.token, 'jwt-1');

    // An ordinary drop keeps the token: a proxy deploy costs no exchange.
    first.socket.close(1012);
    const second = await connected();
    assert.equal(second.token, 'jwt-1');

    second.socket.close(4403);
    const third = await connected();
    assert.equal(third.token, 'jwt-2');

    refuse = true;
    third.socket.close(4403);
    await refused;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(credential, null);
    assert.ok(lines.some((line) => /Sign in to it again/.test(line)));
    assert.equal(bot.stompClient.active, false, 'nothing left trying');
    assert.equal(sockets, 3, 'never connected without a token');
});
