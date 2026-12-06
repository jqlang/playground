import { EMPTY_OUTPUT, sanitizeOutputForSnapshot, type PlaygroundOutput } from './outputState';
import type { HttpMethodType, HttpType, OptionsType } from '@/schemas';

export interface CheatsheetExample {
    readonly query: string;
    readonly description: string;
    readonly json: string;
}

export const CHEATSHEET_EXAMPLES: readonly CheatsheetExample[] = [
    { query: '.', description: 'Return unchanged input', json: '{ "foo": { "bar": { "baz": 123 } } }' },
    { query: '.foo', description: 'Extract value at key "foo"', json: '{ "foo": { "bar": "baz" } }' },
    { query: '.foo.bar', description: 'Extract nested value at key "foo.bar"', json: '{ "foo": { "bar": "baz" } }' },
    { query: '.[]', description: 'Iterate over array elements', json: '[1, 2, 3]' },
    { query: '{foo: .foo, bar: .bar}', description: 'Construct an object with keys "foo" and "bar"', json: '{ "foo": 1, "bar": 2 }' },
    { query: 'length', description: 'Get the length of an array or string', json: '[1, 2, 3]' },
    { query: 'keys', description: 'Get keys of an object as an array', json: '{ "foo": 1, "bar": 2 }' },
    { query: '.[] | select(.foo == "bar")', description: 'Filter array elements where "foo" equals "bar"', json: '[{ "foo": "bar" }, { "foo": "baz" }]' },
    { query: 'map(.foo)', description: 'Map over array and extract "foo" from each element', json: '[{ "foo": 1 }, { "foo": 2 }]' },
    { query: 'if .foo then .bar else .baz end', description: 'Conditional logic', json: '{ "foo": true, "bar": "yes", "baz": "no" }' },
    { query: '"\\(.foo)"', description: 'String interpolation with "foo"', json: '{ "foo": "bar" }' },
    { query: 'add', description: 'Sum all numbers in an array', json: '[1, 2, 3]' },
    { query: '.foo | contains(["bar"])', description: 'Check if "foo" contains "bar"', json: '{ "foo": ["bar", "baz"] }' }
];

export interface WorkspaceSnapshot {
    json: string | undefined;
    http: HttpType | undefined;
    query: string;
    options: OptionsType;
    output: PlaygroundOutput;
}

export interface ClickEventLike {
    button: number;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    defaultPrevented: boolean;
}

export function hasHttpDraftContent(http: { method?: HttpMethodType; url?: string; headers?: string; body?: string } | undefined | null): boolean {
    if (!http) return false;
    return Boolean((http.method && http.method !== 'GET') || http.url?.trim() || http.headers?.trim() || http.body?.trim());
}

export function buildExampleHref(json: string, query: string): string {
    const params = new URLSearchParams({ j: json, q: query });
    return `/?${params.toString()}`;
}

export function isPlainLeftClick(event: ClickEventLike): boolean {
    return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function captureUndoSnapshot(current: WorkspaceSnapshot, next: { json: string; query: string }): WorkspaceSnapshot | null {
    const hasHttp = hasHttpDraftContent(current.http);
    if (!current.json?.trim() && !current.query.trim() && current.options.length === 0 && !hasHttp) {
        return null;
    }
    if (!hasHttp && current.options.length === 0 && current.json === next.json && current.query === next.query) {
        return null;
    }
    return {
        json: current.json,
        http: hasHttp && current.http ? { ...current.http } : undefined,
        query: current.query,
        options: [...current.options],
        output: sanitizeOutputForSnapshot(current.output),
    };
}

export function getUndoRestoreState(snapshot: WorkspaceSnapshot, isRunning: boolean): WorkspaceSnapshot & { shouldRun: boolean } {
    return {
        ...snapshot,
        output: isRunning && snapshot.http ? { ...EMPTY_OUTPUT } : snapshot.output,
        shouldRun: isRunning && !snapshot.http,
    };
}
