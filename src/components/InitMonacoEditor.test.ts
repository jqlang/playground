import { afterEach, describe, expect, it, vi } from 'vitest';

const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((release) => { resolve = release; });
    return { promise, resolve };
};

describe('InitMonacoEditor', () => {
    afterEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.unstubAllGlobals();
        delete globalThis.MonacoEnvironment;
    });

    it('is a no-op during SSR and can still initialize when a browser becomes available', async () => {
        const config = vi.fn();
        const featuresLoaded = vi.fn();
        vi.stubGlobal('window', undefined);
        vi.doMock('@monaco-editor/react', () => ({ loader: { config } }));
        vi.doMock('monaco-editor/features/register.all', () => {
            featuresLoaded();
            return {};
        });
        vi.doMock('monaco-editor/languages/features/json/register', () => ({}));
        vi.doMock('monaco-editor/editor', () => ({ editor: {} }));

        const { InitMonacoEditor } = await import('./InitMonacoEditor');
        await InitMonacoEditor();

        expect(config).not.toHaveBeenCalled();
        expect(featuresLoaded).not.toHaveBeenCalled();
        expect(globalThis.MonacoEnvironment).toBeUndefined();

        vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' } });
        await InitMonacoEditor();
        expect(featuresLoaded).toHaveBeenCalledTimes(1);
        expect(config).toHaveBeenCalledTimes(1);
    });

    it('sets worker routing before sequential ESM imports and configures the imported Monaco without AMD paths', async () => {
        const events: string[] = [];
        const featuresGate = deferred();
        const jsonGate = deferred();
        const fakeMonaco = { editor: {}, languages: {} };
        const config = vi.fn((opts: Record<string, unknown>) => {
            events.push('loader.config');
            expect(opts).toEqual({ monaco: fakeMonaco });
            expect(opts).not.toHaveProperty('paths');
        });

        vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' } });
        vi.doMock('@monaco-editor/react', () => ({ loader: { config } }));
        vi.doMock('monaco-editor/features/register.all', async () => {
            expect(globalThis.MonacoEnvironment?.getWorker).toBeTypeOf('function');
            events.push('features started');
            await featuresGate.promise;
            events.push('features finished');
            return {};
        });
        vi.doMock('monaco-editor/languages/features/json/register', async () => {
            events.push('json started');
            await jsonGate.promise;
            events.push('json finished');
            return {};
        });
        vi.doMock('monaco-editor/editor', () => {
            events.push('editor');
            return fakeMonaco;
        });

        const { InitMonacoEditor } = await import('./InitMonacoEditor');
        const initialization = InitMonacoEditor();
        // Attach immediately so a failing boundary assertion cannot become an unhandled rejection.
        const outcome = initialization.catch((error: unknown) => error);
        try {
            await vi.waitFor(() => expect(events).toContain('features started'));
            await nextTurn();
            expect(events).toEqual(['features started']);
            expect(config).not.toHaveBeenCalled();
            featuresGate.resolve();
            await vi.waitFor(() => expect(events).toContain('json started'));
            await nextTurn();
            expect(events).toEqual(['features started', 'features finished', 'json started']);
            expect(config).not.toHaveBeenCalled();
            jsonGate.resolve();
            expect(await outcome).toBeUndefined();
            expect(events).toEqual([
                'features started', 'features finished', 'json started', 'json finished', 'editor', 'loader.config',
            ]);
            expect(config).toHaveBeenCalledTimes(1);
        } finally {
            featuresGate.resolve();
            jsonGate.resolve();
            await outcome;
        }
    });

    it('routes json and default labels to their ESM module workers', async () => {
        const workerCalls: Array<{ url: URL; options: WorkerOptions | undefined }> = [];
        class FakeWorker {
            constructor(url: URL, options?: WorkerOptions) {
                workerCalls.push({ url, options });
            }
        }

        vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' } });
        vi.stubGlobal('Worker', FakeWorker);
        vi.doMock('@monaco-editor/react', () => ({ loader: { config: vi.fn() } }));
        vi.doMock('monaco-editor/features/register.all', () => ({}));
        vi.doMock('monaco-editor/languages/features/json/register', () => ({}));
        vi.doMock('monaco-editor/editor', () => ({ editor: {} }));

        const { InitMonacoEditor } = await import('./InitMonacoEditor');
        await InitMonacoEditor();

        const getWorker = globalThis.MonacoEnvironment?.getWorker;
        expect(getWorker).toBeTypeOf('function');
        getWorker!('workerMain.js', 'json');
        getWorker!('workerMain.js', 'editorWorkerService');
        getWorker!('workerMain.js', 'unknown-language');

        expect(workerCalls).toHaveLength(3);
        expect(workerCalls[0].url.href).toMatch(/monaco-editor\/languages\/features\/json\/json\.worker(?:\.js)?$/);
        expect(workerCalls[0].options).toEqual({ type: 'module' });
        for (const call of workerCalls.slice(1)) {
            expect(call.url.href).toMatch(/monaco-editor\/editor\/editor\.worker(?:\.js)?$/);
            expect(call.options).toEqual({ type: 'module' });
        }
    });

    it('coalesces concurrent calls so none resolve before loader.config completes', async () => {
        const featuresGate = deferred();
        const config = vi.fn();
        const featuresLoaded = vi.fn();

        vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' } });
        vi.doMock('@monaco-editor/react', () => ({ loader: { config } }));
        vi.doMock('monaco-editor/features/register.all', async () => {
            featuresLoaded();
            await featuresGate.promise;
            return {};
        });
        vi.doMock('monaco-editor/languages/features/json/register', () => ({}));
        vi.doMock('monaco-editor/editor', () => ({ editor: {} }));

        const { InitMonacoEditor } = await import('./InitMonacoEditor');
        const resolved = [false, false, false];
        const calls = [0, 1, 2].map((idx) => InitMonacoEditor().then(() => {
            expect(config).toHaveBeenCalledTimes(1);
            resolved[idx] = true;
        }));
        const outcome = Promise.all(calls).catch((error: unknown) => error);

        try {
            await vi.waitFor(() => expect(featuresLoaded).toHaveBeenCalledTimes(1));
            await nextTurn();
            expect(resolved).toEqual([false, false, false]);
            expect(featuresLoaded).toHaveBeenCalledTimes(1);
            expect(config).not.toHaveBeenCalled();
        } finally {
            featuresGate.resolve();
            await outcome;
        }
        expect(await outcome).toEqual([undefined, undefined, undefined]);
        expect(resolved).toEqual([true, true, true]);
        await InitMonacoEditor();
        expect(config).toHaveBeenCalledTimes(1);
    });

    it('clears the cached promise after a shared failure so a subsequent call retries cleanly', async () => {
        let attempt = 0;
        const config = vi.fn();

        vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' } });
        vi.doMock('@monaco-editor/react', () => ({ loader: { config } }));
        vi.doMock('monaco-editor/features/register.all', () => {
            attempt += 1;
            if (attempt === 1) {
                throw new Error('chunk fetch failed');
            }
            return {};
        });
        vi.doMock('monaco-editor/languages/features/json/register', () => ({}));
        vi.doMock('monaco-editor/editor', () => ({ editor: {} }));

        const { InitMonacoEditor } = await import('./InitMonacoEditor');
        const results = await Promise.allSettled([InitMonacoEditor(), InitMonacoEditor()]);
        for (const result of results) {
            expect(result.status).toBe('rejected');
            if (result.status === 'rejected') {
                expect(result.reason).toHaveProperty('cause', new Error('chunk fetch failed'));
            }
        }
        expect(config).not.toHaveBeenCalled();

        await InitMonacoEditor();
        expect(attempt).toBe(2);
        expect(config).toHaveBeenCalledTimes(1);
    });
});
