import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { runFly as launcher } from '../../scripts/fly-start.mjs';

type ChildEnvironment = Record<string, string | undefined>;
type RecordEntry = { role: string; event: string; env?: ChildEnvironment; command?: string; body?: string };
type Options = {
    env: ChildEnvironment;
    signals: EventEmitter;
    healthUrl: string;
    log: (line: string) => void;
    timings: Record<string, number>;
    spawnProcess: (command: string, args: string[], options: Omit<SpawnOptions, 'env'> & { env: ChildEnvironment }) => ChildProcess;
};
const runFly = launcher as (options: Options) => Promise<number>;
const fixture = fileURLToPath(new URL('../../test/fly-child.mjs', import.meta.url));
const token = 'fake-tunnel-canary-never-print';
const database = 'fake-database-canary-never-print';
const cleanups: (() => Promise<void>)[] = [];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeout = 2500) {
    const deadline = Date.now() + timeout;
    while (!predicate() && Date.now() < deadline) await pause(10);
    expect(predicate()).toBe(true);
}

async function setup(overrides: Partial<Options> = {}) {
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, '::1', resolve));
    const address = reservation.address();
    if (!address || typeof address === 'string') throw new Error('No local fixture port');
    const port = address.port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const children: { role: string; child: ChildProcess; command: string; args: string[]; env: ChildEnvironment }[] = [];
    const records: RecordEntry[] = [];
    const output: string[] = [];
    const signals = new EventEmitter();
    const options: Options = {
        env: { PATH: process.env.PATH, TUNNEL_TOKEN: token, DATABASE_URL: database, NODE_OPTIONS: '--no-warnings', PORT: '9999', HOSTNAME: 'wrong.invalid' },
        signals,
        healthUrl: `http://[::1]:${port}/api/health`,
        log: (line) => { output.push(line); },
        spawnProcess(command, args, childOptions) {
            const role = command === process.execPath ? 'app' : 'connector';
            const child = spawn(process.execPath, [fixture], {
                ...childOptions,
                env: { NODE_ENV: 'test', ...childOptions.env, FIXTURE_ROLE: role, FIXTURE_APP_PORT: String(port), ...(role === 'app' ? { PORT: String(port) } : {}) },
                stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            });
            children.push({ role, child, command, args, env: childOptions.env });
            child.on('message', (record: RecordEntry) => records.push(record));
            child.on('exit', () => records.push({ role, event: 'exit' }));
            return child;
        },
        ...overrides,
        timings: { startup: 1500, interval: 25, probe: 80, unhealthyLimit: 3, connectorDrain: 300, appDrain: 200, reap: 100, restart: 30, restartMax: 60, restartLimit: 3, stable: 1000, ...overrides.timings },
    };
    const done = runFly(options);
    cleanups.push(async () => {
        signals.emit('SIGTERM');
        for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await Promise.race([done, pause(1000)]);
    });
    const matching = (role: string, event: string) => records.filter((record) => record.role === role && record.event === event);
    const child = (role: string) => children.filter((entry) => entry.role === role).slice(-1)[0]?.child;
    const send = async (role: string, command: string) => {
        const before = records.filter((record) => record.role === role && record.command === command).length;
        child(role)?.send(command);
        if (command !== 'exit') await until(() => records.filter((record) => record.role === role && record.command === command).length > before);
    };
    const ready = async () => {
        await until(() => matching('app', 'started').length === 1);
        await send('app', 'healthy');
        await until(() => matching('connector', 'started').length === 1);
    };
    return { children, records, output, signals, done, matching, child, send, ready, port };
}

async function setupOverlap() {
    return setup({
        env: { TUNNEL_TOKEN: token, TUNNEL_FAILURE_POLICY: 'public-overlap' },
        timings: { restartLimit: 5, cooldown: 700, stable: 10_000 },
    });
}

async function exhaustConnectorBurst(run: Awaited<ReturnType<typeof setup>>, previousStarts = 0) {
    for (let count = 1; count <= 5; count++) {
        await until(() => run.matching('connector', 'started').length === previousStarts + count);
        await run.send('connector', 'exit');
    }
    await until(() => run.matching('connector', 'exit').length === previousStarts + 5);
    const probes = run.matching('app', 'health-probe').length;
    await until(() => run.matching('app', 'health-probe').length >= probes + 2);
}

afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe('Fly process supervisor', () => {
    it('starts the IPv6 app first and waits for health before advertising the connector', async () => {
        const run = await setup();
        await until(() => run.matching('app', 'health-probe').length >= 2);
        expect(run.matching('connector', 'started')).toHaveLength(0);
        expect(await (await fetch(`http://[::1]:${run.port}/`)).text()).toBe('app is serving');
        await run.send('app', 'healthy');
        await until(() => run.matching('connector', 'started').length === 1);
        expect(run.children[0].args).toEqual(['server.js']);
        expect(run.children[0].env).toMatchObject({ HOSTNAME: '::', PORT: '3000' });
        expect(run.children[1].command).toBe('/usr/local/bin/cloudflared');
        expect(run.children[1].args).toEqual(['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:2000', '--grace-period', '30s', 'run']);
        run.signals.emit('SIGTERM');
        expect(await run.done).toBe(0);
    });

    it('isolates child credentials and redacts a token split across connector output chunks', async () => {
        const run = await setup();
        await run.ready();
        expect(run.matching('app', 'started')[0].env).toMatchObject({ DATABASE_URL: database });
        expect(run.matching('app', 'started')[0].env).not.toHaveProperty('TUNNEL_TOKEN');
        expect(run.matching('connector', 'started')[0].env).toMatchObject({ TUNNEL_TOKEN: token });
        expect(run.matching('connector', 'started')[0].env).not.toHaveProperty('DATABASE_URL');
        expect(run.matching('connector', 'started')[0].env).not.toHaveProperty('NODE_OPTIONS');
        expect(JSON.stringify(run.children.map(({ args }) => args))).not.toContain(token);
        expect(JSON.stringify(run.children.map(({ args }) => args))).not.toContain(database);
        await run.send('connector', 'log-token');
        await until(() => run.output.join('').includes('[redacted]'));
        expect(run.output.join('')).not.toContain(token);
        expect(run.output.join('')).not.toContain(database);
    });

    it('rejects a missing token before spawning either child', async () => {
        const run = await setup({ env: { DATABASE_URL: database } });
        expect(await run.done).toBe(1);
        expect(run.children).toHaveLength(0);
        expect(run.output.join('')).toContain('TUNNEL_TOKEN');
        expect(run.output.join('')).not.toContain(database);
    });

    it('bounds startup when the app never becomes healthy', async () => {
        const run = await setup();
        expect(await run.done).toBe(1);
        expect(run.matching('connector', 'started')).toHaveLength(0);
        expect(run.matching('app', 'exit')).toHaveLength(1);
    });

    it('withdraws after sustained failed health but tolerates one transient failure', async () => {
        const run = await setup();
        await run.ready();
        await run.send('app', 'unhealthy');
        const before = run.matching('app', 'health-probe').length;
        await until(() => run.matching('app', 'health-probe').length > before);
        await run.send('app', 'healthy');
        await pause(120);
        expect(run.matching('connector', 'sigterm')).toHaveLength(0);
        await run.send('app', 'hang-health');
        expect(await run.done).toBe(1);
        expect(run.records.findIndex((record) => record.role === 'connector' && record.event === 'sigterm')).toBeLessThan(run.records.findIndex((record) => record.role === 'app' && record.event === 'sigterm'));
    });

    it('restarts a lost connector while the existing public app keeps serving', async () => {
        const run = await setup();
        await run.ready();
        await run.send('connector', 'exit');
        await until(() => run.matching('connector', 'started').length === 2);
        expect(run.matching('app', 'sigterm')).toHaveLength(0);
        expect(await (await fetch(`http://[::1]:${run.port}/`)).text()).toBe('app is serving');
        expect(run.matching('app', 'started')).toHaveLength(1);
    });

    it('bounds repeated connector exits instead of restarting forever', async () => {
        const run = await setup();
        await run.ready();
        for (let count = 1; count <= 3; count++) {
            await until(() => run.matching('connector', 'started').length === count);
            await run.send('connector', 'exit');
        }
        expect(await run.done).toBe(1);
        expect(run.matching('connector', 'started')).toHaveLength(3);
        expect(run.matching('app', 'exit')).toHaveLength(1);
    });

    it('keeps public overlap serving and retries after each bounded connector burst and cooldown', async () => {
        const run = await setupOverlap();
        await run.ready();
        for (const previousStarts of [0, 5]) {
            await exhaustConnectorBurst(run, previousStarts);
            const cooling = Date.now();
            const probes = run.matching('app', 'health-probe').length;
            await pause(300);
            expect(run.matching('connector', 'started')).toHaveLength(previousStarts + 5);
            expect(run.matching('app', 'health-probe').length).toBeGreaterThan(probes + 2);
            expect(run.matching('app', 'sigterm')).toHaveLength(0);
            expect(await (await fetch(`http://[::1]:${run.port}/`)).text()).toBe('app is serving');
            await until(() => run.matching('connector', 'started').length === previousStarts + 6, 1000);
            expect(Date.now() - cooling).toBeLessThan(1000);
        }
        expect(run.matching('app', 'started')).toHaveLength(1);
        run.signals.emit('SIGTERM');
        expect(await run.done).toBe(0);
    });

    it('stops an unhealthy app during public-overlap cooldown without waiting for another connector', async () => {
        const run = await setupOverlap();
        await run.ready();
        await exhaustConnectorBurst(run);
        const start = Date.now();
        await run.send('app', 'hang-health');
        expect(await Promise.race([run.done, pause(500).then(() => 'timeout')])).toBe(1);
        expect(Date.now() - start).toBeLessThan(500);
        expect(run.matching('connector', 'started')).toHaveLength(5);
        expect(run.matching('app', 'sigterm')).toHaveLength(1);
    });

    it.each(['SIGTERM', 'SIGINT'])('interrupts public-overlap cooldown promptly on %s', async (signal) => {
        const run = await setupOverlap();
        await run.ready();
        await exhaustConnectorBurst(run);
        run.signals.emit(signal);
        expect(await Promise.race([run.done, pause(300).then(() => 'timeout')])).toBe(0);
        expect(run.matching('app', 'sigterm')).toHaveLength(1);
        expect(run.matching('connector', 'started')).toHaveLength(5);
    });

    it('still rejects a missing token before startup during public overlap', async () => {
        const run = await setup({ env: { TUNNEL_FAILURE_POLICY: 'public-overlap' } });
        expect(await run.done).toBe(1);
        expect(run.children).toHaveLength(0);
    });

    it('withdraws the connector when the app exits unexpectedly', async () => {
        const run = await setup();
        await run.ready();
        await run.send('app', 'exit');
        expect(await run.done).toBe(1);
        expect(run.matching('connector', 'sigterm')).toHaveLength(1);
        expect(run.matching('connector', 'exit')).toHaveLength(1);
    });

    it('keeps the app alive until a connector request drains after SIGTERM', async () => {
        const run = await setup();
        await run.ready();
        await run.send('connector', 'request');
        await until(() => run.matching('app', 'request-started').length === 1);
        run.signals.emit('SIGTERM');
        await until(() => run.matching('connector', 'sigterm').length === 1);
        run.signals.emit('SIGTERM');
        expect(run.matching('app', 'sigterm')).toHaveLength(0);
        expect(await (await fetch(`http://[::1]:${run.port}/`)).text()).toBe('app is serving');
        await run.send('app', 'finish-request');
        expect(await run.done).toBe(0);
        expect(run.matching('connector', 'request-finished')[0].body).toBe('finished request');
        expect(run.records.findIndex((record) => record.role === 'connector' && record.event === 'exit')).toBeLessThan(run.records.findIndex((record) => record.role === 'app' && record.event === 'sigterm'));
    });

    it('kills stuck children after bounded connector and app drain periods', async () => {
        const run = await setup();
        await run.ready();
        await run.send('connector', 'ignore-stop');
        await run.send('app', 'ignore-stop');
        const start = Date.now();
        run.signals.emit('SIGTERM');
        expect(await run.done).toBe(0);
        expect(Date.now() - start).toBeLessThan(1500);
        expect(run.child('connector')?.signalCode).toBe('SIGKILL');
        expect(run.child('app')?.signalCode).toBe('SIGKILL');
    });
});
