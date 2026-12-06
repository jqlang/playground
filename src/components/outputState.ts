export type StderrKind = 'none' | 'warning' | 'error';

export interface JqStreamResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

export interface PlaygroundOutput {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    stderrKind: StderrKind;
    isRunning: boolean;
}

export const EMPTY_OUTPUT: PlaygroundOutput = {
    stdout: '',
    stderr: '',
    exitCode: null,
    stderrKind: 'none',
    isRunning: false,
};

export const RUNNING_OUTPUT: PlaygroundOutput = {
    stdout: 'Running...',
    stderr: '',
    exitCode: null,
    stderrKind: 'none',
    isRunning: true,
};

export function fromJqExecutionResult({ stdout, stderr, exitCode }: JqStreamResult): PlaygroundOutput {
    return {
        stdout,
        stderr,
        exitCode,
        stderrKind: stderr.length === 0 ? 'none' : exitCode === 0 ? 'warning' : 'error',
        isRunning: false,
    };
}

export function fromClientError(message: string): PlaygroundOutput {
    return {
        stdout: '',
        stderr: `Error: ${message}`,
        exitCode: null,
        stderrKind: 'error',
        isRunning: false,
    };
}

export function getStderrLabel({ exitCode, stderrKind }: Pick<PlaygroundOutput, 'exitCode' | 'stderrKind'>): string {
    if (stderrKind === 'none') return '';
    if (exitCode === null) return 'Error';
    if (exitCode === 0) return 'Stderr';
    return `Stderr (exit ${exitCode})`;
}

export function sanitizeOutputForSnapshot(output: PlaygroundOutput): PlaygroundOutput {
    return output.isRunning ? { ...EMPTY_OUTPUT } : { ...output };
}
