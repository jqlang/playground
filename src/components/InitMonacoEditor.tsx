import { loader } from '@monaco-editor/react';

let initPromise: Promise<void> | null = null;

export const InitMonacoEditor = (): Promise<void> => {
    if (typeof window === 'undefined') {
        return Promise.resolve();
    }

    if (!initPromise) {
        initPromise = (async () => {
            globalThis.MonacoEnvironment = {
                getWorker(_moduleId: string, label: string) {
                    if (label === 'json') {
                        return new Worker(new URL('monaco-editor/languages/features/json/json.worker', import.meta.url), { type: 'module' });
                    }
                    return new Worker(new URL('monaco-editor/editor/editor.worker', import.meta.url), { type: 'module' });
                },
            };

            await import('monaco-editor/features/register.all');
            await import('monaco-editor/languages/features/json/register');
            const monaco = await import('monaco-editor/editor');
            loader.config({ monaco });
        })().catch((error) => {
            initPromise = null;
            throw error;
        });
    }

    return initPromise;
};
