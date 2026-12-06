import { describe, it, expect } from 'vitest';
import { Snippet } from '@/schemas';
import { EMPTY_OUTPUT, RUNNING_OUTPUT, fromJqExecutionResult } from './outputState';
import {
    CHEATSHEET_EXAMPLES,
    hasHttpDraftContent,
    buildExampleHref,
    isPlainLeftClick,
    captureUndoSnapshot,
    getUndoRestoreState,
    type WorkspaceSnapshot,
} from './exampleLoading';

describe('buildExampleHref', () => {
    it('builds a root query-string URL with j and q parameters for every cheatsheet example', () => {
        expect(CHEATSHEET_EXAMPLES).toHaveLength(13);

        for (const example of CHEATSHEET_EXAMPLES) {
            const href = buildExampleHref(example.json, example.query);
            expect(href.startsWith('/?')).toBe(true);

            const parsed = new URL(href, 'https://play.jqlang.org');
            const j = parsed.searchParams.get('j') ?? undefined;
            const q = parsed.searchParams.get('q') ?? undefined;

            expect(j).toBe(example.json);
            expect(q).toBe(example.query);
            expect(Snippet.parse({ json: j, query: q })).toEqual({
                json: example.json,
                query: example.query,
            });
        }
    });
});

describe('isPlainLeftClick', () => {
    const baseEvent = {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
    };

    it('returns true for an unmodified primary left-click', () => {
        expect(isPlainLeftClick(baseEvent)).toBe(true);
    });

    it('returns false when modifier keys, non-primary button, or defaultPrevented are set', () => {
        expect(isPlainLeftClick({ ...baseEvent, metaKey: true })).toBe(false);
        expect(isPlainLeftClick({ ...baseEvent, ctrlKey: true })).toBe(false);
        expect(isPlainLeftClick({ ...baseEvent, shiftKey: true })).toBe(false);
        expect(isPlainLeftClick({ ...baseEvent, altKey: true })).toBe(false);
        expect(isPlainLeftClick({ ...baseEvent, button: 1 })).toBe(false);
        expect(isPlainLeftClick({ ...baseEvent, button: 2 })).toBe(false);
        expect(isPlainLeftClick({ ...baseEvent, defaultPrevented: true })).toBe(false);
    });
});

describe('hasHttpDraftContent', () => {
    it('treats undefined, null, and an untouched GET form as blank', () => {
        expect(hasHttpDraftContent(undefined)).toBe(false);
        expect(hasHttpDraftContent(null)).toBe(false);
        expect(hasHttpDraftContent({})).toBe(false);
        expect(hasHttpDraftContent({ method: 'GET', url: '', headers: '', body: '' })).toBe(false);
        expect(hasHttpDraftContent({ method: 'GET', url: '  ', headers: '\n', body: ' ' })).toBe(false);
    });

    it('treats non-default method, URL, headers, or body as non-blank even when URL is empty', () => {
        expect(hasHttpDraftContent({ method: 'POST', url: '' })).toBe(true);
        expect(hasHttpDraftContent({ method: 'GET', url: '', headers: '{"X-A":"1"}' })).toBe(true);
        expect(hasHttpDraftContent({ method: 'POST', url: '', body: '{"draft":true}' })).toBe(true);
        expect(hasHttpDraftContent({ method: 'GET', url: '', body: '{"draft":true}' })).toBe(true);
        expect(hasHttpDraftContent({ method: 'GET', url: 'https://example.com' })).toBe(true);
    });
});

describe('captureUndoSnapshot', () => {
    const nextExample = { json: '{ "foo": { "bar": "baz" } }', query: '.foo.bar' };

    it('returns null for a blank, whitespace-only, or untouched GET HTTP workspace', () => {
        expect(
            captureUndoSnapshot(
                { json: undefined, http: undefined, query: '', options: [], output: fromJqExecutionResult({ stdout: '', stderr: '', exitCode: 0 }) },
                nextExample
            )
        ).toBeNull();
        expect(
            captureUndoSnapshot(
                { json: '  \n ', http: undefined, query: '   ', options: [], output: fromJqExecutionResult({ stdout: '', stderr: '', exitCode: 0 }) },
                nextExample
            )
        ).toBeNull();
        expect(
            captureUndoSnapshot(
                { json: undefined, http: { method: 'GET', url: '  ' }, query: '', options: [], output: fromJqExecutionResult({ stdout: '', stderr: '', exitCode: 0 }) },
                nextExample
            )
        ).toBeNull();
    });

    it('returns null when the workspace already matches the clicked example with no options or HTTP', () => {
        expect(
            captureUndoSnapshot(
                { json: nextExample.json, http: undefined, query: nextExample.query, options: [], output: fromJqExecutionResult({ stdout: '"baz"', stderr: '', exitCode: 0 }) },
                nextExample
            )
        ).toBeNull();
    });

    it('captures a defensive clone when options differ even if json and query match', () => {
        const current: WorkspaceSnapshot = {
            json: nextExample.json,
            http: undefined,
            query: nextExample.query,
            options: ['-r'],
            output: fromJqExecutionResult({ stdout: 'baz', stderr: '', exitCode: 0 }),
        };
        const snapshot = captureUndoSnapshot(current, nextExample);
        expect(snapshot).toEqual(current);

        current.options.push('-c');
        expect(snapshot?.options).toEqual(['-r']);
    });

    it('captures null-input (-n) workspaces without JSON', () => {
        const current: WorkspaceSnapshot = {
            json: undefined,
            http: undefined,
            query: '1 + 1',
            options: ['-n'],
            output: fromJqExecutionResult({ stdout: '2', stderr: '', exitCode: 0 }),
        };
        expect(captureUndoSnapshot(current, nextExample)).toEqual(current);
    });

    it('captures option-only workspaces and omits an untouched HTTP form', () => {
        const current: WorkspaceSnapshot = {
            json: undefined,
            http: { method: 'GET', url: '  ' },
            query: '',
            options: ['-n'],
            output: fromJqExecutionResult({ stdout: '2', stderr: '', exitCode: 0 }),
        };
        expect(captureUndoSnapshot(current, nextExample)).toEqual({
            ...current,
            http: undefined,
        });
    });

    it('captures JSON-only workspaces when query is empty', () => {
        const current: WorkspaceSnapshot = {
            json: '{"mine":1}',
            http: undefined,
            query: '',
            options: [],
            output: fromJqExecutionResult({ stdout: '', stderr: '', exitCode: 0 }),
        };
        expect(captureUndoSnapshot(current, nextExample)).toEqual(current);
    });

    it('captures incomplete HTTP drafts (e.g. POST + body with empty URL) and completed HTTP requests with result as independent clones', () => {
        const draftHttp = {
            method: 'POST' as const,
            url: '',
            headers: undefined,
            body: '{"draft":true}',
        };
        const draftCurrent: WorkspaceSnapshot = {
            json: undefined,
            http: draftHttp,
            query: '',
            options: [],
            output: fromJqExecutionResult({ stdout: '', stderr: '', exitCode: 0 }),
        };
        expect(captureUndoSnapshot(draftCurrent, nextExample)).toEqual(draftCurrent);

        const http = {
            method: 'POST' as const,
            url: 'https://example.com/data.json',
            headers: '{"Accept":"application/json"}',
            body: '{"a":1}',
        };
        const current: WorkspaceSnapshot = {
            json: undefined,
            http,
            query: '.a',
            options: ['-c'],
            output: fromJqExecutionResult({ stdout: '"created"', stderr: '', exitCode: 0 }),
        };
        const snapshot = captureUndoSnapshot(current, nextExample);
        expect(snapshot).toEqual(current);

        http.url = 'https://mutated.example.com';
        expect(snapshot?.http?.url).toBe('https://example.com/data.json');
    });
    it('clones completed stdout, stderr, and exit code independently', () => {
        const current: WorkspaceSnapshot = {
            json: '{"a":1}', http: undefined, query: 'debug | .a', options: [],
            output: fromJqExecutionResult({ stdout: '1', stderr: '["DEBUG:",{"a":1}]', exitCode: 0 }),
        };
        const snapshot = captureUndoSnapshot(current, nextExample);
        expect(snapshot?.output).toEqual(current.output);
        expect(snapshot?.output).not.toBe(current.output);
        current.output.stderr = 'changed';
        expect(snapshot?.output.stderr).toBe('["DEBUG:",{"a":1}]');
    });

    it('sanitizes running output before capture', () => {
        const snapshot = captureUndoSnapshot({
            json: '{}', http: undefined, query: '.', options: [], output: RUNNING_OUTPUT,
        }, nextExample);
        expect(snapshot?.output).toEqual(EMPTY_OUTPUT);
        expect(snapshot?.output).not.toBe(EMPTY_OUTPUT);
    });

});

describe('getUndoRestoreState', () => {
    const local: WorkspaceSnapshot = {
        json: undefined,
        http: undefined,
        query: 'now',
        options: ['-n'],
        output: fromJqExecutionResult({ stdout: '1796534766.865', stderr: '', exitCode: 0 }),
    };

    it('preserves a settled null-input result instead of running a nondeterministic query again', () => {
        expect(getUndoRestoreState(local, false)).toEqual({ ...local, shouldRun: false });
    });

    it('preserves a settled JSON result instead of running its query again', () => {
        const snapshot: WorkspaceSnapshot = { ...local, json: '{}', options: [] };
        expect(getUndoRestoreState(snapshot, false)).toEqual({ ...snapshot, shouldRun: false });
    });

    it('reruns interrupted local work so it can finish', () => {
        const snapshot = { ...local, output: RUNNING_OUTPUT };
        expect(getUndoRestoreState(snapshot, true)).toEqual({ ...snapshot, shouldRun: true });
    });

    it('restores empty output for interrupted HTTP work without replaying the request', () => {
        const snapshot: WorkspaceSnapshot = {
            ...local,
            http: { method: 'POST', url: 'https://example.com', body: '{"n":1}' },
            options: [],
            output: RUNNING_OUTPUT,
        };
        expect(getUndoRestoreState(snapshot, true)).toEqual({
            ...snapshot,
            output: EMPTY_OUTPUT,
            shouldRun: false,
        });
    });

    it('preserves settled HTTP output verbatim even when it is literally Running...', () => {
        const snapshot: WorkspaceSnapshot = {
            ...local,
            http: { method: 'POST', url: 'https://example.com' },
            query: '.message',
            options: ['-r'],
            output: fromJqExecutionResult({ stdout: 'Running...', stderr: '', exitCode: 0 }),
        };
        expect(getUndoRestoreState(snapshot, false)).toEqual({ ...snapshot, shouldRun: false });
    });
});
