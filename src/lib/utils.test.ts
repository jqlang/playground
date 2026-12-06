import { describe, it, expect } from 'vitest';
import { formatJqCommand, hasInputSource } from './utils';
import type { HttpType } from '@/schemas';

const http: HttpType = { method: 'GET', url: 'https://example.com' };

describe('hasInputSource', () => {
    it('is true when JSON is present', () => {
        expect(hasInputSource('{"a":1}', undefined, [])).toBe(true);
    });

    it('is true when HTTP is present', () => {
        expect(hasInputSource(undefined, http, [])).toBe(true);
    });

    it('is true for -n (null input) even with no json/http', () => {
        expect(hasInputSource(undefined, undefined, ['-n'])).toBe(true);
        expect(hasInputSource('', null, ['-r', '-n'])).toBe(true);
    });

    it('is false when there is no source and no -n', () => {
        expect(hasInputSource(undefined, undefined, [])).toBe(false);
        expect(hasInputSource('', null, ['-r'])).toBe(false);
    });
});

describe('formatJqCommand', () => {
    it('formats with a single space when options are empty', () => {
        expect(formatJqCommand('.', [])).toBe("jq '.'");
    });

    it('defaults to no options when omitted', () => {
        expect(formatJqCommand('.')).toBe("jq '.'");
    });

    it('includes single and multiple options in order', () => {
        expect(formatJqCommand('.', ['-r'])).toBe("jq -r '.'");
        expect(formatJqCommand('.', ['-c', '-r'])).toBe("jq -c -r '.'");
    });

    it('ignores empty or whitespace-only option entries', () => {
        expect(formatJqCommand('.', [''])).toBe("jq '.'");
        expect(formatJqCommand('.', ['', '-r', '  '])).toBe("jq -r '.'");
    });

    it('preserves spaces, pipes, and newlines inside the query', () => {
        expect(formatJqCommand('.foo | map(.bar)', [])).toBe("jq '.foo | map(.bar)'");
        expect(formatJqCommand('.a\n| .b', ['-r'])).toBe("jq -r '.a\n| .b'");
    });
});
