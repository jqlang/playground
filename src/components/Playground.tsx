'use client'

import { useState, useRef, useEffect, useCallback } from 'react';
import { Box, Container, Link, Paper, Typography } from '@mui/material';
import Header from './Header';
import { PLAYGROUND_CONTAINER_SX, getPlaygroundAreaSx } from './playgroundLayout';
import JSONEditor from './JSONEditor';
import QueryEditor from './QueryEditor';
import OptionsSelector from './OptionsSelector';
import OutputEditor from './OutputEditor';
import { ThemeProvider } from './ThemeProvider';
import { Notification, NotificationProps } from './Notification';
import { formatJqCommand, generateMessageId, hasInputSource, normalizeLineBreaks, prettifyZodError } from '@/lib/utils';
import { JQWorker } from '@/workers';
import { useRouter } from 'next/navigation';
import { HttpMethodType, HttpType, Snippet, SnippetType, OptionsType, Options } from '@/schemas';
import { SnippetCreateResponse, SnippetError } from '@/schemas/api';
import { ZodError } from 'zod';
import { captureUndoSnapshot, getUndoRestoreState, hasHttpDraftContent, type WorkspaceSnapshot } from './exampleLoading';

import { EMPTY_OUTPUT, RUNNING_OUTPUT, fromClientError, fromJqExecutionResult, type PlaygroundOutput } from './outputState';
import type { JqExecutionResult } from '@/workers/shared/jq';

const runTimeout = 30000;

class RunError extends Error {
    runId: number;
    constructor(runID: number, message: string) {
        super(message);
        this.runId = runID;
    }
}

class RunResult {
    runId: number;
    result: JqExecutionResult;
    constructor(runID: number, result: JqExecutionResult) {
        this.runId = runID;
        this.result = result;
    }
}

export interface PlaygroundProps {
    input?: SnippetType
    initialNotification?: NotificationProps
}

export function Playground({ input, initialNotification }: PlaygroundProps) {
    return (
        <ThemeProvider>
            <PlaygroundElement input={input} initialNotification={initialNotification} />
        </ThemeProvider>
    );
}

function PlaygroundElement({ input, initialNotification }: PlaygroundProps) {
    const router = useRouter();
    const [output, setOutput] = useState<PlaygroundOutput>(EMPTY_OUTPUT);

    const [http, setHttp] = useState<HttpType | undefined>(input?.http ?? undefined);
    const [json, setJson] = useState<string | undefined>(input?.json ?? undefined);
    const [query, setQuery] = useState<string>(input?.query || '');
    const [options, setOptions] = useState<OptionsType>(input?.options || []);
    const [httpRestoreKey, setHttpRestoreKey] = useState(0);

    const [minEditorHeight, setMinEditorHeight] = useState<number>(0);
    const [minQueryEditorHeight, setQueryMinEditorHeight] = useState<number>(0);
    const [notification, setNotification] = useState<NotificationProps | undefined>(initialNotification);

    const workerRef = useRef<JQWorker | null>(null);
    const skippedRunStateRef = useRef<Pick<WorkspaceSnapshot, 'json' | 'http' | 'query' | 'options'> | null>(null);
    const runIdRef = useRef<number | null>(null);
    const nextRunIdRef = useRef(0);
    const runTimeoutRef = useRef<NodeJS.Timeout | null>(null);

    const terminateWorker = useCallback(() => {
        if (workerRef.current) {
            workerRef.current.terminate();
            workerRef.current = null;
        }
    }, []);

    const clearRunTimeout = useCallback(() => {
        if (runTimeoutRef.current) {
            clearTimeout(runTimeoutRef.current);
            runTimeoutRef.current = null;
        }
        runIdRef.current = null;
    }, []);

    const updateMinHeight = useCallback(() => {
        const height = window.innerHeight - 64 - 110;
        const editorHeight = height * 2 / 3;
        const queryEditorHeight = height / 3;
        const minHeight = 130;
        setMinEditorHeight(Math.max(editorHeight, minHeight));
        setQueryMinEditorHeight(Math.max(queryEditorHeight, minHeight));
    }, []);

    useEffect(() => {
        updateMinHeight();
        window.addEventListener('resize', updateMinHeight);
        return () => {
            window.removeEventListener('resize', updateMinHeight);
            clearRunTimeout();
            terminateWorker();
        };
    }, [updateMinHeight, clearRunTimeout, terminateWorker]);

    const runJQ = useCallback((runId: number, json: string | undefined, http: HttpType | undefined, query: string, options: string[], timeout: number): Promise<RunResult> => {
        terminateWorker();
        return new Promise<RunResult>((resolve, reject) => {
            try {
                const worker = new JQWorker(timeout);
                workerRef.current = worker;

                const input = Snippet.parse({
                    json: normalizeLineBreaks(json),
                    http: http,
                    query: normalizeLineBreaks(query),
                    options: options
                });
                worker.run(input)
                    .then(result => resolve(new RunResult(runId, result)))
                    .catch(error => reject(new RunError(runId, error.message)));
            } catch (error: any) {
                if (error instanceof ZodError) {
                    const errorMessage = prettifyZodError(error);
                    reject(new RunError(runId, errorMessage));
                }
                reject(new RunError(runId, error.message));
            }
        });
    }, [terminateWorker]);

    const handleJQRun = useCallback((json: string | undefined, http: HttpType | undefined, query: string, options: string[]) => {
        clearRunTimeout();
        terminateWorker();
        setOutput(EMPTY_OUTPUT);

        if (!hasInputSource(json, http, options) || query === '') return;

        setOutput(RUNNING_OUTPUT);
        const runId = ++nextRunIdRef.current;
        runIdRef.current = runId;

        runTimeoutRef.current = setTimeout(() => {
            runJQ(runId, json, http, query, options, runTimeout)
                .then(result => {
                    if (runIdRef.current === result.runId) {
                        runIdRef.current = null;
                        setOutput(fromJqExecutionResult(result.result));
                    }
                })
                .catch(error => {
                    if (runIdRef.current === error.runId) {
                        runIdRef.current = null;
                        setOutput(fromClientError(error.message));
                    }
                });
        }, 500);
    }, [clearRunTimeout, terminateWorker, runJQ]);

    useEffect(() => {
        const skipped = skippedRunStateRef.current;
        if (skipped && json === skipped.json && http === skipped.http && query === skipped.query && options === skipped.options) {
            return;
        }
        skippedRunStateRef.current = null;
        handleJQRun(json, http, query, options);
    }, [json, http, query, options, handleJQRun]);

    const handleJSONEditorChange = useCallback((value: string | undefined) => {
        setJson(value);
        setHttp(undefined);
    }, [setJson, setHttp]);

    const handleQueryEditorChange = useCallback((value: string | undefined) => {
        setQuery(value ?? '');
    }, [setQuery]);

    const handleOptionsSelectorChange = useCallback((options: string[]) => {
        const opts = Options.parse(options);
        setOptions(opts);
    }, [setOptions]);

    const handleHttp = useCallback((method: HttpMethodType, url?: string, headers?: string, body?: string) => {
        const nextHttp: HttpType = { method, url: url || '', headers, body };
        if (!hasHttpDraftContent(nextHttp)) {
            setHttp(prev => (prev === undefined ? prev : undefined));
            return;
        }
        setHttp(prev => (prev && prev.method === nextHttp.method && prev.url === nextHttp.url && prev.headers === nextHttp.headers && prev.body === nextHttp.body ? prev : nextHttp));
        setJson(prev => (prev === undefined ? prev : undefined));
    }, [setHttp, setJson]);

    const handleShare = useCallback(async () => {
        if (!hasInputSource(json, http, options) || !query) {
            setNotification({
                message: 'Please provide a Query, and either JSON/HTTP data or the -n (null input) flag.',
                messageId: generateMessageId(),
                severity: 'error',
            });
            return;
        }

        try {
            const body: SnippetType = { json, http, query, options };
            const response = await fetch('/api/snippets', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });

            const data = await response.json();

            if (!response.ok) {
                const errorData = data as SnippetError;
                const errorMessage = errorData.errors?.join(', ') || errorData.error || response.statusText;
                throw new Error(errorMessage);
            }

            const successData = data as SnippetCreateResponse;
            if (successData.slug) {
                router.push(`/s/${successData.slug}`);
            } else {
                throw new Error('Unexpected response: Missing slug');
            }
        } catch (error: any) {
            setNotification({
                message: error.message || 'An unexpected error occurred.',
                messageId: generateMessageId(),
                severity: 'error',
            });
        }
    }, [json, http, query, options, router]);

    const onExampleClick = useCallback((exampleJson: string, exampleQuery: string) => {
        const isRunning = runIdRef.current !== null;
        let snapshot = captureUndoSnapshot({ json, http, query, options, output }, { json: exampleJson, query: exampleQuery });
        setJson(exampleJson);
        setQuery(exampleQuery);
        setHttp(undefined);
        setOptions([]);

        if (!snapshot) {
            setNotification(prev => (prev?.actionLabel === 'Undo' ? undefined : prev));
            return;
        }

        let undone = false;
        const messageId = generateMessageId();
        setNotification({
            message: 'Loaded example',
            messageId,
            severity: 'info',
            actionLabel: 'Undo',
            autoHideDuration: 10000,
            onAction: () => {
                if (undone || !snapshot) return;
                undone = true;
                const restored = getUndoRestoreState(snapshot, isRunning);
                clearRunTimeout();
                terminateWorker();
                skippedRunStateRef.current = restored.shouldRun ? null : restored;
                setOutput(restored.output);
                setJson(restored.json);
                setHttp(restored.http);
                setQuery(restored.query);
                setOptions(restored.options);
                if (restored.http) setHttpRestoreKey(key => key + 1);
            },
            onDismiss: () => {
                snapshot = null;
                setNotification(prev => (prev?.messageId === messageId ? undefined : prev));
            },
        });
    }, [json, http, query, options, output, clearRunTimeout, terminateWorker]);

    const onCopyClick = useCallback(() => {
        navigator.clipboard.writeText(formatJqCommand(query, options))
            .then(() => setNotification({ message: 'Copied command', messageId: generateMessageId(), severity: 'success' }))
            .catch(error => setNotification({ message: error.message, messageId: generateMessageId(), severity: 'error' }));
    }, [query, options]);

    return (
        <Box sx={{ display: 'flex', flexDirection: 'column', bgcolor: 'background.default', color: 'text.primary' }}>
            <Header onShare={handleShare} onExampleClick={onExampleClick} onCopyClick={onCopyClick} enableCopyButton={!!query.length} />
            <Container
                sx={{
                    flexGrow: 1,
                    py: 2,
                    display: 'flex',
                    flexDirection: 'column',
                    minWidth: '100%',
                }}
            >
                <Box sx={PLAYGROUND_CONTAINER_SX}>
                    <Box sx={getPlaygroundAreaSx('query')}>
                        <Box sx={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: minQueryEditorHeight }}>
                            <QueryEditor value={query} handleChange={handleQueryEditorChange} />
                        </Box>
                        <Box>
                            <OptionsSelector options={options} setOptions={handleOptionsSelectorChange} />
                        </Box>
                    </Box>
                    <Box sx={getPlaygroundAreaSx('json', minEditorHeight)}>
                        <JSONEditor json={json} http={http} httpRestoreKey={httpRestoreKey} handleJSONChange={handleJSONEditorChange} handleHTTPChange={handleHttp} />
                    </Box>
                    <Box sx={getPlaygroundAreaSx('output', minEditorHeight)}>
                        <OutputEditor output={output} />
                    </Box>
                </Box>
                <Box sx={{ textAlign: 'center' }}>
                    <Typography variant="body1" sx={{ color: 'text.secondary' }}>
                        jq playground is open-source and licensed under the MIT license.<br />
                        All jq queries and HTTP requests to fetch JSON are processed locally in your browser.<br />
                        Snippets are only sent to the server when you choose to share them.<br />
                        View the&nbsp;
                        <Link href="https://github.com/jqlang/playground" style={{ textDecoration: 'none', color: 'inherit' }}>
                            source code
                        </Link>
                        &nbsp;on GitHub.
                    </Typography>
                </Box>
                <Notification
                    message={notification?.message}
                    messageId={notification?.messageId}
                    severity={notification?.severity}
                    actionLabel={notification?.actionLabel}
                    onAction={notification?.onAction}
                    onDismiss={notification?.onDismiss}
                    autoHideDuration={notification?.autoHideDuration}
                />
            </Container>
        </Box>
    );
}
