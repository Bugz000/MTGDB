'use strict';

const { fork: defaultFork } = require('node:child_process');

class Supervisor {
    constructor(scriptPath, argv, {
        env = {},
        backoffMinMs = 2000,
        backoffMaxMs = 30_000,
        heartbeatTimeoutMs = 60_000,
        bootGraceMs = 300_000,
        pollMs = 5000,
        forceKillAfterMs = 10_000,
        forkProcess = defaultFork,
        processEnv = process.env,
        writeLog = (line) => console.log(line),
        now = Date.now,
        setTimer = setTimeout,
        clearTimer = clearTimeout,
        setRepeatingTimer = setInterval,
        clearRepeatingTimer = clearInterval,
        exit = (code) => process.exit(code),
    } = {}) {
        Object.assign(this, {
            scriptPath, argv, env, backoffMinMs, backoffMaxMs,
            heartbeatTimeoutMs, bootGraceMs, pollMs, forceKillAfterMs,
            forkProcess, processEnv, writeLog, now, setTimer, clearTimer,
            setRepeatingTimer, clearRepeatingTimer, exit,
        });
        this.backoff = backoffMinMs;
        this.child = null;
        this.watchdog = null;
        this.restartTimer = null;
        this.forceTimer = null;
        this.intentionalShutdown = false;
        this.restartCount = 0;
        this.lastHeartbeatAt = this.now();
        this.bootStartedAt = this.now();
    }

    log(message) {
        const timestamp = new Date(this.now()).toISOString().replace('T', ' ').substring(0, 19);
        this.writeLog(`[${timestamp}] [SUPERVISOR] ${message}`);
    }

    clearWatchdog() {
        if (this.watchdog) {
            this.clearRepeatingTimer(this.watchdog);
            this.watchdog = null;
        }
    }

    armWatchdog() {
        this.clearWatchdog();
        this.watchdog = this.setRepeatingTimer(() => {
            const grace = Math.max(this.heartbeatTimeoutMs, this.bootGraceMs - (this.now() - this.bootStartedAt));
            const silentFor = this.now() - this.lastHeartbeatAt;
            if (silentFor <= grace) return;
            this.log(`No heartbeat from worker (PID ${this.child && this.child.pid}) in ${Math.round(silentFor / 1000)}s (allowed ${Math.round(grace / 1000)}s) — assuming HANG. Force-killing.`);
            this.kill('SIGKILL');
        }, this.pollMs);
    }

    kill(signal) {
        try { if (this.child) this.child.kill(signal); } catch (error) { /* best effort */ }
    }

    scheduleRestart() {
        if (this.intentionalShutdown || this.restartTimer) return;
        const delay = this.backoff;
        this.backoff = Math.min(this.backoffMaxMs, this.backoff * 2);
        this.restartTimer = this.setTimer(() => {
            this.restartTimer = null;
            this.spawn();
        }, delay);
        this.restartTimer.unref?.();
    }

    spawn() {
        if (this.intentionalShutdown || this.child) return;
        this.bootStartedAt = this.now();
        this.lastHeartbeatAt = this.now();
        this.log(`Launching worker (attempt #${this.restartCount + 1})...`);

        try {
            this.child = this.forkProcess(this.scriptPath, this.argv, {
                env: { ...this.processEnv, ...this.env },
                stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            });
        } catch (error) {
            this.log(`FATAL: could not even fork the worker process: ${error.message}. Retrying in ${this.backoff}ms.`);
            this.scheduleRestart();
            return;
        }

        const child = this.child;
        this.restartCount++;
        this.log(`Worker launched with PID ${child.pid}.`);

        child.on('message', (message) => {
            if (!message || typeof message !== 'object') return;
            if (message.type === 'heartbeat') this.lastHeartbeatAt = this.now();
            else if (message.type === 'shutdown-intentional') this.intentionalShutdown = true;
            else if (message.type === 'ready') this.backoff = this.backoffMinMs;
        });
        const finish = (code, signal) => {
            if (this.child !== child) return;
            this.child = null;
            this.clearWatchdog();
            if (this.forceTimer) { this.clearTimer(this.forceTimer); this.forceTimer = null; }
            if (this.intentionalShutdown) {
                this.log('Worker exited intentionally (code=' + code + ' signal=' + signal + '). Supervisor exiting.');
                this.exit(0);
                return;
            }
            this.log('Worker exited unexpectedly (code=' + code + ' signal=' + signal + '). Restarting in ' + this.backoff + 'ms...');
            this.scheduleRestart();
        };
        child.on('error', (error) => {
            this.log('Worker process error: ' + error.message);
            // A failed spawn has no PID and may emit close without exit.
            if (!child.pid) finish(null, 'spawn-error');
        });
        child.on('exit', finish);
        child.on('close', finish);

        this.armWatchdog();
    }

    start() { this.spawn(); }

    requestShutdown(signal) {
        if (this.forceTimer) return;
        this.intentionalShutdown = true;
        if (this.restartTimer) { this.clearTimer(this.restartTimer); this.restartTimer = null; }
        if (!this.child) { this.exit(0); return; }
        const child = this.child;
        const fallback = () => { if (this.child === child) this.kill(signal); };
        if (child.connected && typeof child.send === 'function') {
            try { child.send({ type: 'shutdown', signal }, (error) => { if (error) fallback(); }); }
            catch { fallback(); }
        } else fallback();
        this.forceTimer = this.setTimer(() => {
            this.log(`Worker did not exit within ${this.forceKillAfterMs / 1000}s of ${signal} — force-killing.`);
            this.kill('SIGKILL');
        }, this.forceKillAfterMs);
    }
}

module.exports = { Supervisor };