import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockUpsertSnippet = vi.fn();
vi.mock('@/lib/prisma', () => ({
    UpsertSnippet: (...args: unknown[]) => mockUpsertSnippet(...args),
}));
vi.mock('@sentry/node', () => ({
    captureException: vi.fn(),
}));

import { POST } from './route';

function makeRequest(body: unknown) {
    return new Request('http://localhost/api/snippets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('POST /api/snippets', () => {
    beforeEach(() => {
        mockUpsertSnippet.mockReset();
        mockUpsertSnippet.mockResolvedValue({ slug: 'test-slug' });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('normalizes CRLF and bare CR queries identically to LF before upserting', async () => {
        const crlfRes = await POST(makeRequest({ json: '{"a":1}', query: '.a\r\n| .' }));
        const lfRes = await POST(makeRequest({ json: '{"a":1}', query: '.a\n| .' }));
        const crRes = await POST(makeRequest({ json: '{"a":1}', query: '.a\r| .' }));

        expect(crlfRes.status).toBe(200);
        expect(lfRes.status).toBe(200);
        expect(crRes.status).toBe(200);
        expect(await crlfRes.json()).toEqual({ slug: 'test-slug' });
        expect(mockUpsertSnippet).toHaveBeenNthCalledWith(1, { json: '{"a":1}', query: '.a\n| .' });
        expect(mockUpsertSnippet).toHaveBeenNthCalledWith(2, { json: '{"a":1}', query: '.a\n| .' });
        expect(mockUpsertSnippet).toHaveBeenNthCalledWith(3, { json: '{"a":1}', query: '.a\n| .' });
    });

    it('preserves CRLF inside raw json input while normalizing query', async () => {
        const res = await POST(makeRequest({ json: 'foo\r\nbar\r\n', query: '.\r\n', options: ['-R'] }));

        expect(res.status).toBe(200);
        expect(mockUpsertSnippet).toHaveBeenCalledWith({
            json: 'foo\r\nbar\r\n',
            query: '.\n',
            options: ['-R'],
        });
    });

    it('keeps json undefined for -n snippets while normalizing query', async () => {
        const res = await POST(makeRequest({ query: '1 +\r\n2', options: ['-n'] }));

        expect(res.status).toBe(200);
        expect(mockUpsertSnippet).toHaveBeenCalledWith({
            query: '1 +\n2',
            options: ['-n'],
        });
        expect(mockUpsertSnippet.mock.calls[0][0]).not.toHaveProperty('json');
    });

    it('returns 422 for invalid snippets without calling UpsertSnippet', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await POST(makeRequest({ json: '{}', query: '' }));

        expect(res.status).toBe(422);
        expect(mockUpsertSnippet).not.toHaveBeenCalled();
    });
});
