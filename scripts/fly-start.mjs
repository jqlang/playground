import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Only imported tests replace dependencies/timings. The image CMD uses the fixed
// local listener, executable and timings below; app environment cannot redirect
// them. Fly selects public-overlap only while its public HTTP service is active.
export async function runFly({
    env = process.env,
    spawnProcess = spawn,
    signals = process,
    healthUrl = 'http://[::1]:3000/api/health',
    timings = {},
    log = console.log,
} = {}) {
    const timing = {
        startup: 60_000,
        interval: 5_000,
        probe: 2_000,
        unhealthyLimit: 3,
        connectorDrain: 30_000,
        appDrain: 10_000,
        reap: 2_000,
        restart: 1_000,
        restartMax: 8_000,
        restartLimit: 5,
        cooldown: 60_000,
        stable: 60_000,
        ...timings,
    };
    const { TUNNEL_TOKEN: token, TUNNEL_FAILURE_POLICY: failurePolicy, ...appEnv } = env;
    if (!token || /\s/.test(token)) {
        log('[supervisor] A nonempty TUNNEL_TOKEN without whitespace is required');
        return 1;
    }
    const controller = new AbortController();
    let exitCode = 0;
    let app;
    let connector;
    const stop = (code, reason) => {
        if (controller.signal.aborted) return;
        exitCode = code;
        log(`[supervisor] ${reason}`);
        controller.abort();
    };
    const onSignal = () => stop(0, 'Draining connector, then app');
    signals.on('SIGTERM', onSignal);
    signals.on('SIGINT', onSignal);

    function start(role, command, args, childEnv) {
        const child = spawnProcess(command, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
        const managed = { child, exited: false, started: Date.now(), finished: undefined };
        managed.finished = new Promise((resolveExit) => {
            const finish = () => {
                if (managed.exited) return;
                managed.exited = true;
                resolveExit();
                if (role === 'app') stop(1, 'App exited unexpectedly');
            };
            child.once('exit', finish);
            child.once('error', finish);
        });
        for (const stream of [child.stdout, child.stderr]) {
            // Line buffering also redacts credentials split across stream chunks.
            createInterface({ input: stream }).on('line', (line) => log(`[${role}] ${line.replaceAll(token, '[redacted]')}`));
        }
        return managed;
    }

    async function wait(ms) {
        try {
            await delay(ms, undefined, { signal: controller.signal });
        } catch {
            // Shutdown interrupts polling and restart backoff immediately.
        }
    }

    async function healthy(timeout = timing.probe) {
        try {
            const response = await fetch(healthUrl, {
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]),
                redirect: 'error',
            });
            await response.body?.cancel();
            return response.ok;
        } catch {
            return false;
        }
    }

    async function waitForExit(managed, timeout) {
        let timer;
        try {
            await Promise.race([
                managed.finished,
                new Promise((resolveTimeout) => { timer = setTimeout(resolveTimeout, timeout); }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    async function drain(managed, timeout) {
        if (!managed || managed.exited) return;
        managed.child.kill('SIGTERM');
        await waitForExit(managed, timeout);
        if (!managed.exited) {
            managed.child.kill('SIGKILL');
            await waitForExit(managed, timing.reap);
        }
    }

    try {
        app = start('app', process.execPath, ['server.js'], { ...appEnv, HOSTNAME: '::', PORT: '3000' });
        const deadline = Date.now() + timing.startup;
        let ready = false;
        while (!controller.signal.aborted && Date.now() < deadline) {
            ready = await healthy(Math.max(1, Math.min(timing.probe, deadline - Date.now())));
            if (ready) break;
            await wait(Math.min(timing.interval, Math.max(0, deadline - Date.now())));
        }
        if (!ready) stop(1, 'App did not become healthy before the startup deadline');

        let failures = 0;
        let attempts = 0;
        let retryAt = 0;
        while (!controller.signal.aborted) {
            const available = await healthy();
            if (controller.signal.aborted) break;
            failures = available ? 0 : failures + 1;
            if (failures >= timing.unhealthyLimit) {
                stop(1, 'App health failed repeatedly; withdrawing connector');
                break;
            }
            if (connector?.exited) {
                if (Date.now() - connector.started >= timing.stable) attempts = 0;
                if (attempts >= timing.restartLimit) {
                    if (failurePolicy !== 'public-overlap') {
                        stop(1, 'Connector repeatedly exited; restarting replica');
                        break;
                    }
                    log('[supervisor] Connector repeatedly exited; keeping public app serving during cooldown');
                    retryAt = Date.now() + timing.cooldown;
                    attempts = 0;
                } else {
                    log('[supervisor] Connector exited; keeping app serving during retry');
                    retryAt = Date.now() + Math.min(timing.restart * 2 ** Math.max(0, attempts - 1), timing.restartMax);
                }
                connector = undefined;
            }
            if (available && !connector && Date.now() >= retryAt) {
                // Do not inherit DATABASE_URL, NODE_OPTIONS or other app secrets.
                connector = start('connector', '/usr/local/bin/cloudflared', [
                    'tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:2000', '--grace-period', '30s', 'run',
                ], { TUNNEL_TOKEN: token });
                attempts++;
            }
            // cloudflared owns reconnection while its process is alive. A temporary
            // loss of edge connections must not interrupt the public Fly app.
            // Retry deadlines leave health polling and signal handling active.
            const retryWait = !connector && retryAt > Date.now() ? retryAt - Date.now() : timing.interval;
            await wait(Math.min(timing.interval, retryWait));
        }
    } catch {
        // Avoid rendering exception objects that may contain child environment.
        stop(1, 'Unable to supervise app and connector');
    } finally {
        // 30s connector + 2s reap + 10s app + 2s reap = 44s stop budget.
        await drain(connector, timing.connectorDrain);
        await drain(app, timing.appDrain);
        signals.removeListener('SIGTERM', onSignal);
        signals.removeListener('SIGINT', onSignal);
    }
    return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    process.exit(await runFly());
}
