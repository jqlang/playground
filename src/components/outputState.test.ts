import { describe, it, expect } from 'vitest';
import {
    EMPTY_OUTPUT,
    RUNNING_OUTPUT,
    fromJqExecutionResult,
    fromClientError,
    getStderrLabel,
    sanitizeOutputForSnapshot,
} from './outputState';

describe('outputState', () => {
    it('defines empty and running states with no stderr', () => {
        expect(EMPTY_OUTPUT).toEqual({
            stdout: '',
            stderr: '',
            exitCode: null,
            stderrKind: 'none',
            isRunning: false,
        });
        expect(RUNNING_OUTPUT).toEqual({
            stdout: 'Running...',
            stderr: '',
            exitCode: null,
            stderrKind: 'none',
            isRunning: true,
        });
    });

    it('maps clean jq output and empty-stderr non-zero exit to stderrKind none', () => {
        expect(fromJqExecutionResult({ stdout: '1', stderr: '', exitCode: 0 })).toEqual({
            stdout: '1',
            stderr: '',
            exitCode: 0,
            stderrKind: 'none',
            isRunning: false,
        });
        expect(fromJqExecutionResult({ stdout: '', stderr: '', exitCode: 1 })).toEqual({
            stdout: '',
            stderr: '',
            exitCode: 1,
            stderrKind: 'none',
            isRunning: false,
        });
    });

    it('maps exitCode 0 with non-empty stderr (debug/stderr builtin) to warning', () => {
        const output = fromJqExecutionResult({
            stdout: '1',
            stderr: '["DEBUG:",{"a":1}]',
            exitCode: 0,
        });
        expect(output).toEqual({
            stdout: '1',
            stderr: '["DEBUG:",{"a":1}]',
            exitCode: 0,
            stderrKind: 'warning',
            isRunning: false,
        });
        expect(getStderrLabel(output)).toBe('Stderr');
    });

    it('maps non-zero exitCode with stderr to error with exit code label', () => {
        const output = fromJqExecutionResult({
            stdout: '2',
            stderr: 'jq: error: cannot be added',
            exitCode: 5,
        });
        expect(output).toEqual({
            stdout: '2',
            stderr: 'jq: error: cannot be added',
            exitCode: 5,
            stderrKind: 'error',
            isRunning: false,
        });
        expect(getStderrLabel(output)).toBe('Stderr (exit 5)');
    });

    it('maps client-side errors to stderr with empty stdout, null exitCode, and Error label', () => {
        const output = fromClientError('Operation timed out');
        expect(output).toEqual({
            stdout: '',
            stderr: 'Error: Operation timed out',
            exitCode: null,
            stderrKind: 'error',
            isRunning: false,
        });
        expect(getStderrLabel(output)).toBe('Error');
    });

    it.each([
        { exitCode: 0, stderrKind: 'warning' as const, label: 'Stderr' },
        { exitCode: 5, stderrKind: 'error' as const, label: 'Stderr (exit 5)' },
        { exitCode: null, stderrKind: 'error' as const, label: 'Error' },
    ])('labels $stderrKind output with exit code $exitCode independently of result mapping', ({ exitCode, stderrKind, label }) => {
        expect(getStderrLabel({ exitCode, stderrKind })).toBe(label);
    });

    it('returns empty label when stderrKind is none', () => {
        expect(getStderrLabel({ exitCode: 0, stderrKind: 'none' })).toBe('');
        expect(getStderrLabel({ exitCode: null, stderrKind: 'none' })).toBe('');
    });

    it('sanitizes running output to EMPTY_OUTPUT for undo snapshots while cloning completed output', () => {
        expect(sanitizeOutputForSnapshot(RUNNING_OUTPUT)).toEqual(EMPTY_OUTPUT);

        const completed = fromJqExecutionResult({
            stdout: '"created"',
            stderr: '["DEBUG:",{"echo":"created"}]',
            exitCode: 0,
        });
        const cloned = sanitizeOutputForSnapshot(completed);
        expect(cloned).toEqual(completed);
        expect(cloned).not.toBe(completed);
    });
});
