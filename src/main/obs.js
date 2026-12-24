'use strict';

/**
 * The obs-websocket bridge — the whole reason this app exists.
 *
 * obs-websocket v5 ships *inside* OBS 28+, so nothing needs installing on the OBS side: it just needs enabling under
 * Tools -> WebSocket Server Settings. That is why LBCBot does not need a native C++ OBS plugin. Everything the
 * integration promised is here — scene switching, source visibility, recording control, and an event stream — and it
 * only ever needed one long-running local process to talk to.
 *
 * The OBS can be on another computer (2026-11-26): with NDI, the PC running this app is often the source and a second
 * PC runs the OBS that streams. That is why the connection retries on its own (a LAN link drops and comes back, and
 * the other PC's OBS may start after this app) and why this bridge can start and stop the stream.
 *
 * Both directions live in this file:
 *  - OBS -> LBCBot: scene/stream/source events become LBCBot triggers.
 *  - LBCBot -> OBS: the OBS actions attached to triggers are executed here.
 */

const { isSiteHost } = require('./sites');

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30000;
/** obs-websocket's close code for a wrong password: retrying can't fix it, so the loop stops there. */
const AUTH_FAILED = 4009;
/** obs-websocket request statuses for "already streaming" / "not streaming": the stream is already as asked. */
const OUTPUT_RUNNING = 500;
const OUTPUT_NOT_RUNNING = 501;
/** Live stats (2026-11-26): a sample every 2 s while a dashboard watches, for at most 2 minutes per WATCH_STATS. */
const STATS_EVERY_MS = 2000;
const WATCH_MAX_SECONDS = 120;
const WATCH_DEFAULT_SECONDS = 60;
/**
 * The API drops a stats post under 1 s after the last one it took, so an extra post (a state change) waits that out,
 * counted from when the last post finished and with a margin for the network (the two can travel at different speeds).
 */
const STATS_GAP_MS = 1200;
/** A stats post that hangs gives up after this, so it can't stall the sampler. */
const STATS_POST_TIMEOUT_MS = 5000;
/** An OBS request for a sample that takes longer than this counts as failed, so a stalled OBS can't stall the sampler. */
const STATS_CALL_TIMEOUT_MS = 3000;

/** The wait before retry number `attempt` (0-based): 1 s, 2 s, 4 s … capped at 30 s. */
function retryDelay(attempt, min = RETRY_MIN_MS, max = RETRY_MAX_MS) {
    return Math.min(min * (2 ** Math.max(0, attempt)), max);
}

/** obs-websocket's output states as what the stream is doing. A state not listed leaves the stream as it was. */
const STREAM_STATES = {
    OBS_WEBSOCKET_OUTPUT_STARTING: 'starting',
    OBS_WEBSOCKET_OUTPUT_STARTED: 'live',
    OBS_WEBSOCKET_OUTPUT_RECONNECTING: 'reconnecting',
    OBS_WEBSOCKET_OUTPUT_RECONNECTED: 'live',
    OBS_WEBSOCKET_OUTPUT_STOPPING: 'stopping',
    OBS_WEBSOCKET_OUTPUT_STOPPED: 'off',
};

function isAuthError(error) {
    return Boolean(error) && (error.code === AUTH_FAILED || /auth/i.test(error.message || ''));
}

/** The host part of a ws:// URL, for "Connected to 10.0.0.88". */
function hostOf(url) {
    try {
        return new URL(url).hostname;
    } catch (error) {
        return '';
    }
}

class ObsBridge {
    constructor({
        onLog, onStatus, onObsEvent,
        // Live stats go here (POST /api/users/obs/stats), only while a dashboard holds a watch lease.
        onStats = () => {},
        // What the user calls the OBS PC at `host` ("Streaming PC"), for the dashboard's label.
        name = () => '',
        // Loaded here, not at the top, so the tests can pass a stand-in without the package installed.
        client = new (require('obs-websocket-js').default)(),
        settings = () => require('./store').settings(),
        // This connection's saved password (obsconnections.js passes each bridge its own).
        password = () => null,
        setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
    }) {
        this.obs = client;
        this.settings = settings;
        this.password = password;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.now = now;
        this.onLog = onLog || (() => {});
        this.onStatus = onStatus || (() => {});
        this.onObsEvent = onObsEvent || (() => {});
        this.onStats = onStats;
        this.name = name;
        /** When the dashboard's watch runs out (ms epoch); stats are sampled and sent only before it. */
        this.leaseUntil = 0;
        /** Each scheduled stats tick's number: a tick that is no longer the latest does nothing when it fires. */
        this.tickSeq = 0;
        this.tickTimer = null;
        this.lastStatsAt = 0;
        this.sampling = false;
        /** A tick came while a sample was in flight: send again as soon as it's done, so a change isn't 2 s late. */
        this.statsDirty = false;
        /** The previous sample's outputBytes and when it was read, for the bitrate; null until there is one. */
        this.lastBytes = null;
        /** OBS's configured frame rate (GetVideoSettings), read once per connection. */
        this.videoFps = null;
        this.connected = false;
        this.currentScene = null;
        /** Whether a connection is wanted: Connect sets it, Disconnect clears it. Retries run only while it is set. */
        this.wanted = false;
        this.retryTimer = null;
        this.retryAttempt = 0;
        /** One log line per outage, not one per retry: the other PC can be off for a whole evening. */
        this.outageLogged = false;
        /** `off`, `connecting`, `retrying`, `connected`, `needs-password` (none saved) or `bad-password`. */
        this.state = 'off';
        this.error = null;
        this.url = '';
        /** What the stream is doing (`off`, `starting`, `live`, `reconnecting`, `stopping`), and since when it's live. */
        this.stream = { state: 'off', startedAt: null };
        /** Timers for SET_SOURCE_VISIBLE actions with a revertAfterSeconds, keyed so repeats restart the clock. */
        this.revertTimers = new Map();
        this.wireEvents();
    }

    get status() {
        return {
            connected: this.connected,
            state: this.state,
            url: this.url,
            host: hostOf(this.url),
            error: this.error,
            stream: { ...this.stream },
        };
    }

    /** Whether the last try failed only on the password: a new one should be tried at once. */
    get passwordProblem() {
        return this.state === 'bad-password' || this.state === 'needs-password';
    }

    publish() {
        this.onStatus(this.status);
    }

    /**
     * Connect, and keep reconnecting until it works or Disconnect is pressed. Answers whether the first attempt
     * connected. A wrong password stops the loop: only a new password can fix that.
     */
    async connect() {
        this.wanted = true;
        this.retryAttempt = 0;
        this.outageLogged = false;
        this.cancelRetry();
        return this.attempt();
    }

    async attempt() {
        const { obsUrl } = this.settings();
        const password = this.password();
        this.url = obsUrl;
        if (!this.connected) {
            this.state = this.retryAttempt === 0 ? 'connecting' : 'retrying';
            this.publish();
        }
        try {
            await this.obs.connect(obsUrl, password || undefined);
        } catch (error) {
            this.connected = false;
            if (!this.wanted) {
                return false;
            }
            if (isAuthError(error)) {
                this.wanted = false;
                this.state = password ? 'bad-password' : 'needs-password';
                this.error = password
                    ? 'OBS rejected the password. Check Tools → WebSocket Server Settings on that PC.'
                    : 'That OBS needs its password, from Tools → WebSocket Server Settings on that PC.';
                this.onLog(`${this.error} (${error.message})`);
                this.publish();
                return false;
            }
            this.error = `Can't reach OBS at ${hostOf(obsUrl) || obsUrl}. Check that OBS is open there, its WebSocket server is on, and its firewall allows it.`;
            if (!this.outageLogged) {
                this.onLog(`${this.error} Trying again until it answers. (${error.message})`);
                this.outageLogged = true;
            }
            this.scheduleRetry();
            return false;
        }
        if (!this.wanted) {
            // Disconnect was pressed while this attempt was in flight.
            await this.obs.disconnect().catch(() => {});
            return false;
        }
        this.videoFps = null; // another OBS may run at another rate
        this.connected = true;
        this.state = 'connected';
        this.error = null;
        this.retryAttempt = 0;
        this.outageLogged = false;
        const scene = await this.obs.call('GetCurrentProgramScene').catch(() => null);
        this.currentScene = scene ? scene.sceneName || scene.currentProgramSceneName : null;
        await this.readStreamStatus();
        this.onLog(`Connected to OBS at ${obsUrl}.`);
        this.publish();
        this.statsChanged();
        return true;
    }

    scheduleRetry() {
        this.cancelRetry();
        this.state = 'retrying';
        this.publish();
        const delay = retryDelay(this.retryAttempt);
        this.retryAttempt += 1;
        this.retryTimer = this.setTimer(() => {
            this.retryTimer = null;
            if (this.wanted) this.attempt();
        }, delay);
    }

    cancelRetry() {
        if (this.retryTimer) {
            this.clearTimer(this.retryTimer);
            this.retryTimer = null;
        }
    }

    async disconnect() {
        this.wanted = false;
        this.cancelRetry();
        try {
            await this.obs.disconnect();
        } catch (error) {
            // Already gone.
        }
        this.connected = false;
        this.state = 'off';
        this.error = null;
        this.stream = { state: 'off', startedAt: null };
        this.videoFps = null;
        this.clearRevertTimers();
        this.publish();
        this.statsChanged();
    }

    /**
     * Point at another OBS (a new address or password): reconnect there if a connection was wanted, or if the last
     * try failed only on the password.
     */
    async reconnect() {
        if (!this.wanted && !this.passwordProblem) {
            return false;
        }
        this.wanted = false;
        this.cancelRetry();
        await this.obs.disconnect().catch(() => {});
        this.connected = false;
        return this.connect();
    }

    // ------------------------------------------------------------------ the stream

    async readStreamStatus() {
        const status = await this.obs.call('GetStreamStatus').catch(() => null);
        if (!status || !status.outputActive) {
            this.stream = { state: 'off', startedAt: null };
            return;
        }
        this.stream = {
            state: status.outputReconnecting ? 'reconnecting' : 'live',
            startedAt: this.now() - (Number(status.outputDuration) || 0),
        };
    }

    applyStreamState(outputState) {
        const state = STREAM_STATES[outputState];
        if (!state) {
            return;
        }
        let { startedAt } = this.stream;
        if (state === 'live' && startedAt == null) startedAt = this.now();
        if (state === 'off') startedAt = null;
        const changed = state !== this.stream.state;
        this.stream = { state, startedAt };
        this.publish();
        if (changed) this.statsChanged();
    }

    /** Start or stop the stream. Answers `{ ok }`, or `{ ok: false, error }` in words to show. */
    async setStreaming(on) {
        if (!this.connected) {
            return { ok: false, error: 'Not connected to OBS.' };
        }
        try {
            await this.obs.call(on ? 'StartStream' : 'StopStream');
            this.onLog(on ? 'Asked OBS to start the stream.' : 'Asked OBS to stop the stream.');
            return { ok: true };
        } catch (error) {
            if (error && (error.code === OUTPUT_RUNNING || error.code === OUTPUT_NOT_RUNNING)) {
                return { ok: true };
            }
            this.onLog(`Could not ${on ? 'start' : 'stop'} the stream: ${error.message}`);
            return { ok: false, error: on ? 'OBS could not start the stream. Check its Stream settings.' : 'OBS could not stop the stream.' };
        }
    }

    // ------------------------------------------------------------------ OBS -> LBCBot

    /**
     * Translate OBS events into the shapes `POST /api/users/obs/event` expects.
     *
     * Field names here are a contract with `ObsEventService.buildEvent` on the server, which in turn is what the
     * `{scene}` / `{source}` placeholder tokens resolve against. Renaming one side alone leaves tokens rendering
     * literally in alerts, with nothing failing anywhere.
     */
    wireEvents() {
        this.obs.on('ConnectionClosed', () => {
            if (this.connected) {
                this.connected = false;
                this.stream = { state: 'off', startedAt: null };
                this.videoFps = null;
                this.clearRevertTimers();
                this.statsChanged();
                if (this.wanted) {
                    this.onLog('Lost the connection to OBS. Reconnecting…');
                    this.outageLogged = true;
                    this.retryAttempt = 0;
                    this.scheduleRetry();
                } else {
                    this.state = 'off';
                    this.onLog('OBS connection closed.');
                    this.publish();
                }
            }
        });

        this.obs.on('CurrentProgramSceneChanged', ({ sceneName }) => {
            const previousSceneName = this.currentScene;
            this.currentScene = sceneName;
            this.emit('OBS_SCENE_CHANGED', { sceneName, previousSceneName: previousSceneName || '' });
        });

        this.obs.on('StreamStateChanged', ({ outputActive, outputState }) => {
            this.applyStreamState(outputState);
            // OBS emits intermediate states (STARTING, STOPPING) on the same event; only the settled ones are
            // meaningful as a trigger, or a single "go live" would fire twice.
            if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED') {
                this.emit('OBS_STREAM_STARTED', {});
            } else if (outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') {
                this.emit('OBS_STREAM_STOPPED', {});
            } else if (outputActive === undefined) {
                this.onLog(`Ignoring intermediate stream state ${outputState}.`);
            }
        });

        this.obs.on('SceneItemEnableStateChanged', async ({ sceneName, sceneItemId, sceneItemEnabled }) => {
            // The event carries an item id, not a name — resolve it so conditions can match on something a user
            // recognises. A failed lookup still fires, with an empty name, rather than dropping the event.
            let sourceName = '';
            try {
                const list = await this.obs.call('GetSceneItemList', { sceneName });
                const item = (list.sceneItems || []).find((i) => i.sceneItemId === sceneItemId);
                sourceName = item ? item.sourceName : '';
            } catch (error) {
                this.onLog(`Could not resolve source name for item ${sceneItemId}: ${error.message}`);
            }
            this.emit(sceneItemEnabled ? 'OBS_SOURCE_SHOWN' : 'OBS_SOURCE_HIDDEN', { sourceName, sceneName });
        });
    }

    emit(eventType, payload) {
        if (!this.settings().forwardObsEvents) {
            return;
        }
        this.onObsEvent({ eventType, ...payload });
    }

    // ------------------------------------------------------------------ live stats

    get watched() {
        return this.now() < this.leaseUntil;
    }

    /**
     * A dashboard is watching for `seconds` more (capped at 2 minutes, so a closed tab stops the posts soon). A new
     * watch sends the first sample at once, so the widget paints in under a second; a renewal only extends it.
     */
    watchStats(seconds) {
        // A desktop with no OBS set up stays silent: with the app on two PCs, only the one driving OBS answers, and
        // the dashboard never sees the other's "not connected" in between. One with an OBS set up answers even while
        // that OBS is down, retrying, refusing the password or disconnected by hand: the widget says so.
        if (!this.url && !this.connected) {
            return;
        }
        const span = watchSpan(seconds);
        const wasWatched = this.watched;
        this.leaseUntil = Math.max(this.leaseUntil, this.now() + span * 1000);
        if (!wasWatched) {
            this.scheduleStats(0);
        }
    }

    /** Something the dashboard shows changed (OBS connected or dropped, the stream state): send it now if watched. */
    statsChanged() {
        if (this.watched) {
            this.scheduleStats(0);
        }
    }

    /** The next sample in `delay` ms, though never sooner than the API's floor after the last post. */
    scheduleStats(delay) {
        if (this.tickTimer) {
            this.clearTimer(this.tickTimer);
        }
        const floor = this.lastStatsAt ? this.lastStatsAt + STATS_GAP_MS - this.now() : 0;
        const seq = ++this.tickSeq;
        this.tickTimer = this.setTimer(() => {
            if (seq !== this.tickSeq) return;
            this.tickTimer = null;
            return this.statsTick();
        }, Math.max(delay, floor, 0));
    }

    async statsTick() {
        if (!this.watched) {
            this.stopStats();
            return;
        }
        if (this.sampling) {
            // The sample in flight may carry the old state: the one that finishes it sends again.
            this.statsDirty = true;
            return;
        }
        this.sampling = true;
        this.statsDirty = false;
        try {
            const payload = await this.sampleStats();
            await Promise.resolve(this.onStats(payload, { timeoutMs: STATS_POST_TIMEOUT_MS })).catch(() => {});
        } catch (error) {
            // A sample that throws must not end the watch: the next tick tries again.
        } finally {
            this.sampling = false;
            this.lastStatsAt = this.now();
        }
        if (this.watched) {
            this.scheduleStats(this.statsDirty ? 0 : STATS_EVERY_MS);
        } else {
            this.stopStats();
        }
    }

    stopStats() {
        this.leaseUntil = 0;
        this.tickSeq += 1;
        if (this.tickTimer) {
            this.clearTimer(this.tickTimer);
            this.tickTimer = null;
        }
        this.lastBytes = null;
    }

    /**
     * One sample, in the shape POST /api/users/obs/stats takes. Field meanings (obs-websocket v5 protocol doc):
     * network drops are GetStreamStatus's frames skipped/delivered by the stream output; encoder drops are GetStats's
     * output-thread frames ("encoding lag"); render drops are GetStats's render-thread frames ("rendering lag"). fps
     * is OBS's configured frame rate, activeFps what it renders. Bitrate is the change in outputBytes between two
     * samples: null until there are two, 0 while not streaming.
     */
    async sampleStats() {
        const host = hostOf(this.url);
        const base = { connected: false, host, name: this.name(host) || '', sampledAt: this.now() };
        if (!this.connected) {
            this.lastBytes = null;
            return base;
        }
        const [stats, stream, video] = await Promise.all([
            this.callWithin('GetStats'),
            this.callWithin('GetStreamStatus'),
            this.videoFps == null ? this.callWithin('GetVideoSettings') : null,
        ]);
        if (video && Number(video.fpsDenominator) > 0) {
            this.videoFps = Number(video.fpsNumerator) / Number(video.fpsDenominator);
        }
        const at = this.now();
        const payload = { ...base, connected: this.connected, sampledAt: at };
        if (!stream) {
            // GetStreamStatus failed this time (OBS busy, a hiccup): say nothing about the output rather than "off",
            // and keep the bitrate baseline for the next sample.
            payload.stream = { state: this.stream.state, uptimeMs: this.stream.state === 'off' ? 0 : null };
            payload.bitrateKbps = null;
        } else {
            const active = Boolean(stream.outputActive);
            // The state follows OBS's events (they carry starting and stopping); an output OBS says is not running is
            // not live, whatever an event missed while the link was down said.
            const state = !active && (this.stream.state === 'live' || this.stream.state === 'reconnecting') ? 'off' : this.stream.state;
            payload.stream = { state, uptimeMs: active ? Math.max(0, Math.trunc(Number(stream.outputDuration) || 0)) : 0 };
            payload.bitrateKbps = this.bitrate(active ? Number(stream.outputBytes) : null, at);
        }
        payload.fps = this.videoFps == null ? null : round(this.videoFps, 2);
        payload.activeFps = stats ? round(stats.activeFps, 2) : null;
        payload.cpu = stats ? round(stats.cpuUsage, 1) : null;
        payload.memoryMb = stats ? round(stats.memoryUsage, 1) : null;
        payload.diskFreeMb = stats ? round(stats.availableDiskSpace, 0) : null;
        payload.congestion = stream ? round(stream.outputCongestion, 3) : null;
        payload.dropped = {
            network: stream ? frames(stream.outputSkippedFrames, stream.outputTotalFrames) : null,
            encoder: stats ? frames(stats.outputSkippedFrames, stats.outputTotalFrames) : null,
            render: stats ? frames(stats.renderSkippedFrames, stats.renderTotalFrames) : null,
        };
        return payload;
    }

    /** One OBS request for a sample: null if it fails or takes over STATS_CALL_TIMEOUT_MS (a stalled OBS). */
    callWithin(request) {
        return new Promise((resolve) => {
            const timer = this.setTimer(() => resolve(null), STATS_CALL_TIMEOUT_MS);
            this.obs.call(request).then(resolve, () => resolve(null)).finally(() => this.clearTimer(timer));
        });
    }

    /** kbit/s from outputBytes now and at the last sample (bytes x 8 per ms is kbit per s). */
    bitrate(bytes, at) {
        if (bytes == null || !Number.isFinite(bytes)) {
            this.lastBytes = null;
            return 0;
        }
        const last = this.lastBytes;
        this.lastBytes = { bytes, at };
        // No earlier sample, or the count went down (a new stream started): no rate yet.
        if (!last || bytes < last.bytes || at <= last.at) {
            return null;
        }
        return round(((bytes - last.bytes) * 8) / (at - last.at), 1);
    }

    // ------------------------------------------------------------------ LBCBot -> OBS

    /**
     * Execute one OBS action sent by the server.
     *
     * The server forwards the action as an opaque JSON string and never parses it, so this method is the only place
     * that knows the vocabulary. That is deliberate: a new action type ships as a desktop release with no API deploy
     * and no enum constant — and the flip side is that nothing validated it on the way here, so every field is
     * treated as untrusted and an unknown type is logged rather than thrown.
     */
    async execute(command) {
        let action;
        try {
            action = typeof command.action === 'string' ? JSON.parse(command.action) : command.action;
        } catch (error) {
            this.onLog(`Ignored an unreadable OBS action: ${error.message}`);
            return;
        }
        if (!action || !action.type) {
            return;
        }
        // A dashboard asking for stats: answered whether or not OBS is connected (connected: false says it isn't),
        // and never logged, as it repeats every 45 s while a dashboard is open.
        if (action.type === 'WATCH_STATS') {
            this.watchStats(action.seconds);
            return;
        }
        if (!this.connected) {
            this.onLog('Ignored an OBS action — not connected to OBS.');
            return;
        }

        try {
            switch (action.type) {
                case 'SET_SOURCE_VISIBLE':
                    // Reports false when the source isn't in the scene; without this the log below would claim
                    // success immediately after saying it couldn't find the source.
                    if (!(await this.setSourceVisible(action))) {
                        return;
                    }
                    break;
                case 'SWITCH_SCENE':
                    await this.obs.call('SetCurrentProgramScene', { sceneName: action.sceneName });
                    break;
                case 'TOGGLE_MUTE':
                    await this.obs.call('SetInputMute', {
                        inputName: action.inputName,
                        inputMuted: action.muted !== false,
                    });
                    break;
                case 'REFRESH_BROWSER_SOURCE':
                    await this.obs.call('PressInputPropertiesButton', {
                        inputName: action.sourceName,
                        propertyName: 'refreshnocache',
                    });
                    break;
                case 'START_RECORDING':
                    await this.obs.call('StartRecord');
                    break;
                case 'STOP_RECORDING':
                    await this.obs.call('StopRecord');
                    break;
                case 'SAVE_REPLAY_BUFFER':
                    await this.obs.call('SaveReplayBuffer');
                    break;
                case 'START_STREAM':
                case 'STOP_STREAM': {
                    const result = await this.setStreaming(action.type === 'START_STREAM');
                    if (!result.ok) return;
                    break;
                }
                default:
                    this.onLog(`Unknown OBS action type "${action.type}" — ignoring.`);
                    return;
            }
            this.onLog(`OBS: ${action.type}${action.sceneName ? ` (${action.sceneName})` : ''}`);
        } catch (error) {
            this.onLog(`OBS action ${action.type} failed: ${error.message}`);
        }
    }

    async setSourceVisible(action) {
        const sceneName = action.sceneName || this.currentScene;
        const itemId = await this.findSceneItemId(sceneName, action.sourceName);
        if (itemId == null) {
            this.onLog(`Source "${action.sourceName}" not found in scene "${sceneName}".`);
            return false;
        }
        const enabled = action.visible !== false;
        await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId: itemId, sceneItemEnabled: enabled });

        // "Show it for 8 seconds" is the common case for an alert-driven source, so it is built in rather than left
        // to the user to add a second inverse trigger they would have to keep in sync.
        const key = `${sceneName}::${action.sourceName}`;
        const existing = this.revertTimers.get(key);
        if (existing) {
            clearTimeout(existing);
            this.revertTimers.delete(key);
        }
        const revertAfter = Number(action.revertAfterSeconds);
        if (Number.isFinite(revertAfter) && revertAfter > 0) {
            // A repeat fire restarts the clock rather than stacking timers, so rapid alerts leave the source
            // visible for the full window after the LAST one instead of snapping off mid-sequence.
            this.revertTimers.set(key, setTimeout(async () => {
                this.revertTimers.delete(key);
                try {
                    await this.obs.call('SetSceneItemEnabled', {
                        sceneName,
                        sceneItemId: itemId,
                        sceneItemEnabled: !enabled,
                    });
                } catch (error) {
                    this.onLog(`Could not revert "${action.sourceName}": ${error.message}`);
                }
            }, revertAfter * 1000));
        }
        return true;
    }

    async findSceneItemId(sceneName, sourceName) {
        const list = await this.obs.call('GetSceneItemList', { sceneName });
        const item = (list.sceneItems || []).find((i) => i.sourceName === sourceName);
        return item ? item.sceneItemId : null;
    }

    clearRevertTimers() {
        this.revertTimers.forEach((timer) => clearTimeout(timer));
        this.revertTimers.clear();
    }

    // ------------------------------------------------------------------ one-click overlay setup

    /** Put an overlay in a scene: with a background among its `widgets`, as two sources round the game; else as one. */
    addOverlay({ widgets, ...source }) {
        return hasBackground(widgets) ? this.createOverlayHalves(source) : this.createBrowserSource(source);
    }

    /**
     * Create (or update) a browser source for an overlay — the convenience that removes copy-pasting a URL entirely.
     *
     * The URL never touches the clipboard, which matters: a component-view URL used to carry the user's Twitch access
     * AND refresh token, and now carries a scoped overlay key. Minting it here and handing it straight to OBS means it
     * is never displayed, screenshotted, or pasted into a support thread.
     */
    async createBrowserSource({ sceneName, inputName, url, width, height }) {
        const targetScene = sceneName || this.currentScene;
        const settings = sourceSettings(url, { width: width || 1920, height: height || 1080 });

        // OBS allows one source of a name across the whole collection, whatever scene it is in. So this overlay's source
        // is looked for everywhere: found, it is refreshed (new key, new size) and put in the scene if it isn't there yet.
        const kinds = await this.inputKinds();
        // An overlay that was added in halves, and has no background any more: its front half draws all of it, so that is its source.
        const front = (await this.overlaySources(kinds, url)).find((s) => s.half === 'front');
        if (front) settings.url = halfUrl(url, 'front');
        let name = front ? front.name : inputName;
        for (let n = 2; kinds.has(name) && !(await this.showsOverlay(name, kinds.get(name), url)); n += 1) {
            name = `${inputName} (${n})`; // the name is something else's: another overlay named the same, or not a page
        }

        if (kinds.has(name)) {
            if (!(await this.readScene(targetScene)).some((i) => i.holds.has(name))) {
                await this.obs.call('CreateSceneItem', { sceneName: targetScene, sourceName: name, sceneItemEnabled: true });
            }
            await this.obs.call('SetInputSettings', { inputName: name, inputSettings: settings, overlay: true });
            return { created: false, sceneName: targetScene, inputName: name };
        }

        await this.obs.call('CreateInput', {
            sceneName: targetScene,
            inputName: name,
            inputKind: 'browser_source',
            inputSettings: settings,
            sceneItemEnabled: true,
        });
        return { created: true, sceneName: targetScene, inputName: name };
    }

    /**
     * An overlay with a background, as two browser sources with the game between them: its background behind the game, everything else in front
     * (the page draws and plays only its own half, by `half` in the URL's packed data).
     *
     * A source that shows the whole overlay already becomes the front half: only its page changes, so its name (OBS actions go by it), its place,
     * its size and its filters stay. The back half goes wherever that source is seen, and first, so an OBS that stops answering midway leaves the
     * overlay as it was, or with its background twice, never without it; pressing again finishes it.
     *
     * Answers createBrowserSource's `{ created, sceneName, inputName }` for the front half, and `behindName`; `game`, whether there is a game
     * there to go round; and `leftover`, a source still showing the whole overlay in that scene, which is the streamer's to remove.
     */
    async createOverlayHalves({ sceneName, inputName, url, width, height }) {
        const target = sceneName || this.currentScene;
        const kinds = await this.inputKinds();
        const mine = await this.overlaySources(kinds, url);
        const scenes = await this.readScenes(target);
        const seenIn = (scene, name) => scenes.get(scene).some((i) => i.holds.has(name));
        const wholes = mine.filter((s) => s.half == null);
        // Of several that show all of it, the one in this scene.
        const whole = wholes.find((s) => seenIn(target, s.name)) || wholes[0];
        const front = mine.find((s) => s.half === 'front') || whole;
        const back = mine.find((s) => s.half === 'behind');
        const named = (which) => {
            const wanted = `${inputName} (${which} the game)`;
            let name = wanted;
            for (let n = 2; kinds.has(name); n += 1) name = `${wanted} (${n})`;
            return name;
        };
        const behindName = back ? back.name : named('behind');
        const frontName = front ? front.name : named('in front of');

        // The scenes the front half is in: every one, if its source is only now becoming that; else the ones this scene shows. Its background goes with each.
        const owners = front ? [...scenes.keys()].filter((n) => scenes.get(n).some((i) => i.own.has(frontName))) : [];
        const here = seenIn(target, frontName) ? owners.filter((n) => n === target || seenIn(target, n)) : [target];
        const homes = [...new Set([...here, ...(front && front === whole ? owners : [])].flatMap((scene) => homesOf(scene, scenes)))];

        // Both the size the front one has. (OBS leaves out a setting still at its default: so does the back one, then.)
        const size = front ? sizeOf(front.settings) : { width: width || 1920, height: height || 1080 };
        const behindSettings = sourceSettings(halfUrl(url, 'behind'), size);
        if (back) await this.obs.call('SetInputSettings', { inputName: behindName, inputSettings: behindSettings, overlay: true });
        let made = Boolean(back);
        for (const scene of homes) {
            await this.goBehindGame(scene, { target, behindName, frontName, items: scenes.get(scene), add: () => {
                const create = made ? ['CreateSceneItem', { sceneName: scene, sourceName: behindName, sceneItemEnabled: false }]
                    : ['CreateInput', { sceneName: scene, inputName: behindName, inputKind: 'browser_source', inputSettings: behindSettings, sceneItemEnabled: false }];
                made = true;
                return this.obs.call(...create);
            } });
        }

        if (!front) {
            await this.obs.call('CreateInput', { sceneName: target, inputName: frontName, inputKind: 'browser_source', inputSettings: sourceSettings(halfUrl(url, 'front'), size), sceneItemEnabled: true });
        } else {
            if (!seenIn(target, frontName)) await this.obs.call('CreateSceneItem', { sceneName: target, sourceName: frontName, sceneItemEnabled: true });
            await this.obs.call('SetInputSettings', { inputName: frontName, inputSettings: { url: halfUrl(url, 'front') }, overlay: true });
        }
        for (const scene of new Set([target, ...homes])) await this.goInFrontOfGame(scene, frontName);

        const leftover = wholes.find((s) => s.name !== frontName && seenIn(target, s.name));
        return {
            created: !front, sceneName: target, inputName: frontName, behindName,
            game: [target, ...here.flatMap((scene) => homesOf(scene, scenes))].some((scene) => scenes.get(scene).some((i) => i.tier != null)),
            leftover: leftover ? leftover.name : null,
        };
    }

    async inputKinds() {
        const { inputs = [] } = await this.obs.call('GetInputList');
        return new Map(inputs.map((i) => [i.inputName, i.unversionedInputKind || i.inputKind]));
    }

    /** The browser sources that show the overlay `url` does: `[{ name, half, settings }]`, `half` null for the whole of it. */
    async overlaySources(kinds, url) {
        const found = [];
        for (const [name, kind] of kinds) {
            if (kind !== 'browser_source') continue;
            const { inputSettings: settings } = await this.obs.call('GetInputSettings', { inputName: name });
            const page = shownBy(settings, url);
            if (page) found.push({ name, half: page.half, settings });
        }
        return found;
    }

    /**
     * A scene's items, bottom first, each with the names in it: `own`, itself or what its group has; `holds`, those and what a scene shown there
     * has, however deep (a game with its border, overlays shared between scenes); and `shown`, those of them that aren't hidden. `tier` is the
     * likeliest capture among them: 0 a game, 1 a window, a screen or another PC, 2 a camera or a capture card, null none.
     */
    async readScene(sceneName, { group = false, read = new Map() } = {}) {
        if (read.has(sceneName)) return read.get(sceneName);
        read.set(sceneName, []); // (never round in circles, should OBS ever let a scene show itself)
        const { sceneItems = [] } = await this.obs.call(group ? 'GetGroupSceneItemList' : 'GetSceneItemList', { sceneName });
        const out = [];
        for (const item of [...sceneItems].sort((a, b) => (a.sceneItemIndex || 0) - (b.sceneItemIndex || 0))) {
            const isGroup = Boolean(item.isGroup);
            const inside = isGroup || item.sourceType === 'OBS_SOURCE_TYPE_SCENE' ? await this.readScene(item.sourceName, { group: isGroup, read }) : [];
            const names = (key) => new Set([item.sourceName, ...inside.flatMap((i) => [...i[key]])]);
            const tiers = [captureTier(item.inputKind), ...inside.map((i) => i.tier)].filter((t) => t != null);
            out.push({
                ...item, own: isGroup ? names('own') : new Set([item.sourceName]), holds: names('holds'),
                shown: item.sceneItemEnabled === false ? new Set() : names('shown'), tier: tiers.length ? Math.min(...tiers) : null,
            });
        }
        read.set(sceneName, out);
        return out;
    }

    /** Every scene read, by name; `sceneName` always among them. */
    async readScenes(sceneName) {
        const { scenes = [] } = await this.obs.call('GetSceneList');
        const read = new Map();
        const all = new Map();
        for (const name of new Set([sceneName, ...scenes.map((s) => s.sceneName)])) all.set(name, await this.readScene(name, { read }));
        return all;
    }

    /**
     * Put the back half in a scene, by `add` where it isn't there yet: below everything the scene captures, and always below the front half. With
     * no capture there it is just below that, over whatever the one source covered. One already there and below them stays where it was put.
     *
     * It is added hidden, placed, and only then shown, so it is never over a live scene; one found hidden while the overlay shows is one OBS
     * stopped answering in the middle of, and is finished.
     */
    async goBehindGame(sceneName, { target, behindName, frontName, items, add }) {
        // (The front half, or the scene it is about to be added to.)
        const frontIn = (names) => names.has(frontName) || (sceneName !== target && names.has(target));
        const partner = items.find((i) => frontIn(i.holds));
        const shown = !partner || frontIn(partner.shown);
        const held = items.some((i) => i.holds.has(behindName));
        const there = items.find((i) => i.sourceName === behindName);
        const unfinished = !held || (Boolean(there) && there.sceneItemEnabled === false && shown);
        const { sceneItemId } = held ? there || {} : await add();
        // (In a group or a scene of its own, a place is counted from that.)
        if (unfinished && partner && partner.sourceName === frontName) await this.placeLike(sceneName, partner.sceneItemId, sceneItemId);
        const now = await this.readScene(sceneName);
        const at = now.findIndex((i) => i.sourceName === behindName);
        const to = now.findIndex((i) => i.tier != null || frontIn(i.holds));
        if (to >= 0 && at > to) await this.obs.call('SetSceneItemIndex', { sceneName, sceneItemId: now[at].sceneItemId, sceneItemIndex: to });
        if (unfinished && shown) await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: true });
    }

    /**
     * Move a source above the game (a game capture, or with none a window or screen) when it is below all of it. Over one of them already, it is
     * where the streamer put it; and so it is below a camera, which can well go over an overlay.
     */
    async goInFrontOfGame(sceneName, sourceName) {
        const items = await this.readScene(sceneName);
        const now = items.findIndex((i) => i.sourceName === sourceName);
        const best = Math.min(...items.map((i) => (i.tier == null ? Infinity : i.tier)));
        const games = best > 1 ? [] : items.flatMap((i, n) => (i.tier === best ? [n] : []));
        if (now < 0 || !games.length || games[0] < now) return;
        await this.obs.call('SetSceneItemIndex', { sceneName, sceneItemId: items[now].sceneItemId, sceneItemIndex: games[games.length - 1] });
    }

    /** Put a new item where another is (moved, scaled, cropped). Only looks: OBS refusing it is no reason to stop. */
    async placeLike(sceneName, fromId, toId) {
        try {
            const { sceneItemTransform: t } = await this.obs.call('GetSceneItemTransform', { sceneName, sceneItemId: fromId });
            const keys = ['positionX', 'positionY', 'rotation', 'scaleX', 'scaleY', 'alignment', 'cropLeft', 'cropTop', 'cropRight', 'cropBottom'];
            // (OBS refuses bounds of no size, which is what an item without any reports.)
            if (t.boundsType && t.boundsType !== 'OBS_BOUNDS_NONE') keys.push('boundsType', 'boundsAlignment', 'boundsWidth', 'boundsHeight');
            const sceneItemTransform = Object.fromEntries(keys.filter((k) => t[k] != null).map((k) => [k, t[k]]));
            await this.obs.call('SetSceneItemTransform', { sceneName, sceneItemId: toId, sceneItemTransform });
        } catch (error) {
            this.onLog(`Could not place the background like the overlay in "${sceneName}": ${error.message}`);
        }
    }

    /** Whether the input is a browser source of the overlay `url` shows. One whose page can't be read as an overlay's isn't ours to change. */
    async showsOverlay(inputName, kind, url) {
        if (kind !== 'browser_source') return false;
        const { inputSettings } = await this.obs.call('GetInputSettings', { inputName });
        return shownBy(inputSettings, url) != null;
    }

    async getSceneList() {
        if (!this.connected) {
            return [];
        }
        const result = await this.obs.call('GetSceneList').catch(() => null);
        return result ? (result.scenes || []).map((s) => s.sceneName) : [];
    }

    /**
     * Hand every browser source in this OBS a window event (obs-browser's `emit_event`): `name` with `data` as its detail. The VTuber page's
     * frames (vtuber.js), each already checked. Rejects when not connected or OBS refuses it; nothing is retried.
     */
    emitEvent(name, data) {
        if (!this.connected) return Promise.reject(new Error('OBS is not connected'));
        return this.obs.call('CallVendorRequest', {
            vendorName: 'obs-browser',
            requestType: 'emit_event',
            requestData: { event_name: name, event_data: data },
        });
    }
}

/** What a component-view URL packs in its `data` (put in the URL as it is, so a '+' in it is a '+'), or null for any other page. */
function packedIn(url) {
    try {
        const data = JSON.parse(Buffer.from(new URL(url).searchParams.get('data').replace(/ /g, '+'), 'base64').toString());
        return data && typeof data === 'object' ? data : null;
    } catch {
        return null;
    }
}

/** The overlay a URL shows and which half of it (`behind`, `front`, or null for the whole), or null for any other page. */
function pageOf(url) {
    const { overlayId: id, half } = packedIn(url) || {};
    if (!(typeof id === 'string' && id) && !Number.isSafeInteger(id)) return null;
    return { overlayId: String(id), half: half === 'behind' || half === 'front' ? half : null };
}

/** That for a browser source's settings, if it shows the overlay `url` does, from the site itself; else null: it isn't ours to change. */
function shownBy(settings, url) {
    if (!settings || settings.is_local_file) return null;
    const page = pageOf(settings.url);
    const asked = pageOf(url);
    if (!page || !asked || page.overlayId !== asked.overlayId) return null;
    const at = new URL(settings.url);
    return isSiteHost(at.host, url) && at.pathname === '/component-view' ? page : null;
}

/**
 * Where the background goes of an overlay in `scene`: there; or, when that is a scene of overlays shown in others with the game in those, in
 * each of them, since inside it the background could only be over the game. (One with no game of its own that shows it too has it as well.)
 */
function homesOf(scene, scenes) {
    const best = (items) => Math.min(...items.map((i) => (i.tier == null ? Infinity : i.tier)));
    const holding = (outer, name) => scenes.get(outer).some((i) => i.holds.has(name));
    const around = [...scenes.keys()].filter((name) => name !== scene && holding(name, scene));
    const own = best(scenes.get(scene));
    const withGame = around.filter((name) => best(scenes.get(name).filter((i) => !i.holds.has(scene))) < own);
    if (!withGame.length) return [scene];
    const rest = around.filter((name) => !withGame.includes(name) && !withGame.some((g) => holding(g, name)));
    const homes = [...withGame, ...rest];
    return homes.filter((name) => !homes.some((other) => other !== name && holding(name, other))); // (once, where one shows another)
}

/** An overlay's URL for one half of it. */
function halfUrl(url, half) {
    const data = Buffer.from(JSON.stringify({ ...packedIn(url), half })).toString('base64');
    return url.replace(/([?&]data=)[^&#]*/, (_, key) => key + encodeURIComponent(data));
}

function sizeOf(settings) {
    return Object.fromEntries(['width', 'height'].filter((k) => settings[k] != null).map((k) => [k, settings[k]]));
}

function sourceSettings(url, size) {
    return {
        url,
        ...size,
        // An overlay that keeps rendering while hidden burns GPU for nothing; OBS reloads it when shown.
        shutdown: true,
        restart_when_active: false,
    };
}

/** OBS's kinds of capture, likeliest to be the game first. (Whole names' starts: `wasapi_process_output_capture` is sound.) */
const CAPTURES = [
    /^(game_capture|syphon-input)/,
    /^(window_capture|monitor_capture|display_capture|screen_capture|xcomposite_input|xshm_input|pipewire-(desktop|screen|window)-capture|ndi_source)/,
    /^(dshow_input|v4l2_input|av_capture_input|macos-avcapture|decklink-input)/,
];
function captureTier(kind) {
    const tier = CAPTURES.findIndex((k) => k.test(kind || ''));
    return tier < 0 ? null : tier;
}

/** Whether an overlay (as GET /users/overlay has it) has a Background or a 3D Scene, hidden ones too: then it goes in as two halves. */
function hasBackground(widgets) {
    return (Array.isArray(widgets) ? widgets : []).some((w) => {
        try {
            const { background } = JSON.parse(w.effectConfig);
            return w.widgetType === 'FRAME' && Boolean(background) && typeof background === 'object';
        } catch {
            return false;
        }
    });
}

function round(value, places) {
    const n = Number(value);
    if (value == null || !Number.isFinite(n)) return null;
    const f = 10 ** places;
    return Math.round(n * f) / f;
}

function frames(skipped, total) {
    return { skipped: Math.max(0, Math.trunc(Number(skipped) || 0)), total: Math.max(0, Math.trunc(Number(total) || 0)) };
}

/** A dashboard's watch, as watchStats takes it: `seconds` asked, the default when none, capped. */
function watchSpan(seconds) {
    const asked = Number(seconds);
    return Math.min(Number.isFinite(asked) && asked > 0 ? asked : WATCH_DEFAULT_SECONDS, WATCH_MAX_SECONDS);
}

module.exports = { ObsBridge, retryDelay, watchSpan, STREAM_STATES, STATS_EVERY_MS };
