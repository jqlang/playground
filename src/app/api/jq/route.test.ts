import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/workers/server', () => ({
    runJqWithTimeout: vi.fn().mockResolvedValue('{}\n'),
    TimeoutError: class extends Error {},
    PoolOverloadError: class extends Error {},
}));
vi.mock('@sentry/nextjs', () => ({
    captureException: vi.fn(),
}));

function makeRequest(method: 'GET' | 'POST', headers: Record<string, string>) {
    return new Request('http://localhost/api/jq?json=%7B%7D&query=.', {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(method === 'POST' ? { body: JSON.stringify({ json: '{}', query: '.' }) } : {}),
    });
}

describe('/api/jq visitor rate limit', () => {
    const originalTrust = process.env.TRUST_CLOUDFLARE_VISITOR_IP;
    let route: typeof import('./route');
    let consume: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
        vi.resetModules();
        delete process.env.TRUST_CLOUDFLARE_VISITOR_IP;
        const { RateLimiterMemory } = await import('rate-limiter-flexible');
        consume = vi.spyOn(RateLimiterMemory.prototype, 'consume');
        route = await import('./route');
    });

    afterEach(() => {
        vi.restoreAllMocks();
        if (originalTrust === undefined) delete process.env.TRUST_CLOUDFLARE_VISITOR_IP;
        else process.env.TRUST_CLOUDFLARE_VISITOR_IP = originalTrust;
    });

    it.each(['GET', 'POST'] as const)('%s keys trusted visitors by their single IPv4 or IPv6 address', async method => {
        process.env.TRUST_CLOUDFLARE_VISITOR_IP = '1';
        for (const visitor of ['192.0.2.10', '2001:db8::10']) {
            const response = await route[method](makeRequest(method, {
                'cf-connecting-ip': visitor,
                'fly-client-ip': '198.51.100.1',
                'x-forwarded-for': '203.0.113.1, 198.51.100.2',
            }));
            expect(response.status).toBe(200);
            expect(consume).toHaveBeenLastCalledWith(`jq:${visitor}`);
        }
    });

    it.each(['GET', 'POST'] as const)('%s shares a conservative fallback for absent or invalid trusted addresses', async method => {
        process.env.TRUST_CLOUDFLARE_VISITOR_IP = '1';
        const invalidVisitors = [
            undefined, '', 'not-an-ip', '192.0.2.999', '192.0.2.10:443',
            '192.0.2.10, 2001:db8::10', '192.0.2.10, 192.0.2.10',
            '[2001:db8::10]', '2001:db8::10%eth0',
        ];
        for (const [index, visitor] of invalidVisitors.entries()) {
            const response = await route[method](makeRequest(method, {
                ...(visitor === undefined ? {} : { 'cf-connecting-ip': visitor }),
                'fly-client-ip': `198.51.100.${index + 1}`,
                'x-forwarded-for': `203.0.113.${index + 1}`,
                'x-real-ip': '192.0.2.20',
                'cf-connecting-ipv6': '2001:db8::20',
            }));
            expect(response.status).toBe(200);
            expect(consume).toHaveBeenLastCalledWith('jq:cloudflare-unknown');
        }
    });

    it('uses the same bucket for equivalent native IPv6 spellings', async () => {
        process.env.TRUST_CLOUDFLARE_VISITOR_IP = '1';
        for (const visitor of ['2001:0DB8:0000:0000:0000:0000:0000:0010', '2001:db8::10']) {
            expect((await route.GET(makeRequest('GET', { 'cf-connecting-ip': visitor }))).status).toBe(200);
            expect(consume).toHaveBeenLastCalledWith('jq:2001:db8::10');
        }
    });

    it('shares the existing 60-request bucket across GET and POST while separating visitors', async () => {
        process.env.TRUST_CLOUDFLARE_VISITOR_IP = '1';
        for (let index = 0; index < 60; index++) {
            const method = index % 2 === 0 ? 'GET' : 'POST';
            expect((await route[method](makeRequest(method, { 'cf-connecting-ip': '192.0.2.30' }))).status).toBe(200);
        }
        for (const method of ['GET', 'POST'] as const) {
            const response = await route[method](makeRequest(method, { 'cf-connecting-ip': '192.0.2.30' }));
            expect(response.status).toBe(429);
            expect(await response.json()).toEqual({ error: 'Rate limit exceeded. Please retry shortly.' });
            expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
            expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
        }
        expect((await route.GET(makeRequest('GET', { 'cf-connecting-ip': '2001:db8::30' }))).status).toBe(200);
    });

    it.each([undefined, '0', 'true'])('preserves self-hosted header precedence when opt-in is %s', async trust => {
        if (trust !== undefined) process.env.TRUST_CLOUDFLARE_VISITOR_IP = trust;
        const cases: { headers: Record<string, string>; key: string }[] = [
            { headers: { 'fly-client-ip': '198.51.100.1', 'x-forwarded-for': '203.0.113.1, 203.0.113.2' }, key: 'jq:198.51.100.1' },
            { headers: { 'x-forwarded-for': '203.0.113.1, 203.0.113.2' }, key: 'jq:203.0.113.1' },
            { headers: {}, key: 'jq:unknown' },
        ];
        for (const method of ['GET', 'POST'] as const) {
            for (const { headers, key } of cases) {
                const response = await route[method](makeRequest(method, {
                    'cf-connecting-ip': '192.0.2.10',
                    ...headers,
                }));
                expect(response.status).toBe(200);
                expect(consume).toHaveBeenLastCalledWith(key);
            }
        }
    });
});
