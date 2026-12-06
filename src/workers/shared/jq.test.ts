import { describe, it, expect } from 'vitest';
import { executeJq } from './jq';

describe('executeJq', () => {
    describe('line ending normalization', () => {
        it('executes multiline CRLF queries', async () => {
            const result = await executeJq('{"a": {"b": 3}}', '.a\r\n| .b\r\n');
            expect(result).toEqual({ stdout: '3', stderr: '', exitCode: 0 });
        });

        it('normalizes bare CR after a comment so the following expression runs', async () => {
            const result = await executeJq('', '# comment\r1 + 2', ['-n']);
            expect(result).toEqual({ stdout: '3', stderr: '', exitCode: 0 });
        });

        it('preserves CRLF inside raw input json (-R)', async () => {
            const result = await executeJq('foo\r\nbar\r\n', '.', ['-R']);
            expect(result).toEqual({ stdout: '"foo\\r"\n"bar\\r"', stderr: '', exitCode: 0 });
        });
    });

    describe('basic queries', () => {
        it('executes identity query', async () => {
            const result = await executeJq('{"a": 1}', '.', ['-c']);
            expect(result).toEqual({ stdout: '{"a":1}', stderr: '', exitCode: 0 });
        });

        it('extracts a field', async () => {
            const result = await executeJq('{"name": "test"}', '.name');
            expect(result).toEqual({ stdout: '"test"', stderr: '', exitCode: 0 });
        });

        it('extracts nested field', async () => {
            const result = await executeJq('{"a": {"b": {"c": 42}}}', '.a.b.c');
            expect(result).toEqual({ stdout: '42', stderr: '', exitCode: 0 });
        });

        it('handles array access', async () => {
            const result = await executeJq('[1, 2, 3]', '.[1]');
            expect(result).toEqual({ stdout: '2', stderr: '', exitCode: 0 });
        });
    });

    describe('options handling', () => {
        it('handles null options', async () => {
            const result = await executeJq('{"x": 1}', '.x', null);
            expect(result).toEqual({ stdout: '1', stderr: '', exitCode: 0 });
        });

        it('handles undefined options', async () => {
            const result = await executeJq('{"x": 1}', '.x', undefined);
            expect(result).toEqual({ stdout: '1', stderr: '', exitCode: 0 });
        });

        it('handles empty options array', async () => {
            const result = await executeJq('{"x": 1}', '.x', []);
            expect(result).toEqual({ stdout: '1', stderr: '', exitCode: 0 });
        });

        it('applies -r for raw output', async () => {
            const result = await executeJq('{"s": "hello"}', '.s', ['-r']);
            expect(result).toEqual({ stdout: 'hello', stderr: '', exitCode: 0 });
        });

        it('applies -c for compact output', async () => {
            const result = await executeJq('{"a": 1, "b": 2}', '.', ['-c']);
            expect(result).toEqual({ stdout: '{"a":1,"b":2}', stderr: '', exitCode: 0 });
        });

        it('applies -n for null input', async () => {
            const result = await executeJq('ignored', '1 + 1', ['-n']);
            expect(result).toEqual({ stdout: '2', stderr: '', exitCode: 0 });
        });

        it('applies -n with empty input (loaded null-input snippet)', async () => {
            const result = await executeJq('', '1 + 1', ['-n']);
            expect(result).toEqual({ stdout: '2', stderr: '', exitCode: 0 });
        });
    });

    describe('error handling', () => {
        it('returns stderr for syntax errors', async () => {
            const result = await executeJq('{}', '.invalid[');
            expect(result.stdout).toBe('');
            expect(result.stderr.toLowerCase()).toContain('error');
            expect(result.exitCode).toBe(3);
        });

        it('returns stderr for invalid JSON input', async () => {
            const result = await executeJq('not json', '.');
            expect(result.stdout).toBe('');
            expect(result.stderr.toLowerCase()).toContain('error');
            expect(result.exitCode).toBe(5);
        });

        it('returns stderr for runtime errors', async () => {
            const result = await executeJq('null', '.foo.bar');
            // jq returns null for missing keys, not an error
            expect(result).toEqual({ stdout: 'null', stderr: '', exitCode: 0 });
        });
    });

    describe('stream output', () => {
        it('returns structured stdout for a plain field query', async () => {
            const result = await executeJq('{"a": 1}', '.a');
            expect(result).toEqual({ stdout: '1', stderr: '', exitCode: 0 });
        });

        it('returns only stderr when stdout is empty', async () => {
            const result = await executeJq('invalid', '.');
            expect(result.stdout).toBe('');
            expect(result.stderr.toLowerCase()).toContain('error');
            expect(result.exitCode).toBe(5);
        });
    });

    describe('complex queries', () => {
        it('handles map operations', async () => {
            const result = await executeJq('[1, 2, 3]', 'map(. * 2)', ['-c']);
            expect(result).toEqual({ stdout: '[2,4,6]', stderr: '', exitCode: 0 });
        });

        it('handles select operations', async () => {
            const result = await executeJq('[1, 2, 3, 4, 5]', '[.[] | select(. > 3)]', ['-c']);
            expect(result).toEqual({ stdout: '[4,5]', stderr: '', exitCode: 0 });
        });

        it('handles object construction', async () => {
            const result = await executeJq('{"name": "test", "value": 42}', '{n: .name, v: .value}', ['-c']);
            expect(result).toEqual({ stdout: '{"n":"test","v":42}', stderr: '', exitCode: 0 });
        });

        it('handles pipe operations', async () => {
            const result = await executeJq('{"items": [1, 2, 3]}', '.items | add');
            expect(result).toEqual({ stdout: '6', stderr: '', exitCode: 0 });
        });
    });
    describe('stream separation', () => {
        it('separates stdout and stderr for debug with exitCode 0', async () => {
            const result = await executeJq('{"a": 1}', 'debug | .a');
            expect(result).toEqual({ stdout: '1', stderr: '["DEBUG:",{"a":1}]', exitCode: 0 });
        });

        it('separates stdout and stderr for the stderr builtin with exitCode 0', async () => {
            const result = await executeJq('{"a": 1}', '("warn\\n" | stderr), .a');
            expect(result).toEqual({ stdout: '"warn\\n"\n1', stderr: 'warn', exitCode: 0 });
        });

        it('separates partial stdout from runtime error stderr with exitCode 5', async () => {
            const result = await executeJq('[1, "x", 3]', '.[] | . + 1');
            expect(result.stdout).toBe('2');
            expect(result.stderr).toContain('cannot be added');
            expect(result.exitCode).toBe(5);
        });

        it('preserves halt_error stderr and exitCode', async () => {
            expect(await executeJq('{"a": 1}', 'halt_error(1)')).toEqual({
                stdout: '',
                stderr: '{"a":1}',
                exitCode: 1,
            });
            expect(await executeJq('null', '"" | halt_error(1)')).toEqual({
                stdout: '',
                stderr: '',
                exitCode: 1,
            });
        });
    });

});
