import http from 'node:http';

const role = process.env.FIXTURE_ROLE;
const report = (event, detail = {}) => process.send?.({ role, event, ...detail });
let ignoreStop = false;
let healthy = false;
let hangHealth = false;
let active = false;
let stopping = false;
let pending;
let server;

if (role === 'app') {
    server = http.createServer((request, response) => {
        if (request.url === '/api/health') {
            report('health-probe');
            if (hangHealth) return;
            response.writeHead(healthy ? 200 : 503).end('health');
        } else if (request.url === '/slow') {
            pending = response;
            report('request-started');
        } else {
            response.end('app is serving');
        }
    });
    server.listen(Number(process.env.PORT), process.env.HOSTNAME, () => report('started', { env: process.env }));
} else {
    report('started', { env: process.env });
}

process.on('message', (message) => {
    if (message === 'healthy') healthy = true;
    if (message === 'unhealthy') healthy = false;
    if (message === 'hang-health') hangHealth = true;
    if (message === 'ignore-stop') ignoreStop = true;
    if (message === 'exit') process.exit(7);
    if (message === 'finish-request') pending.end('finished request');
    if (message === 'log-token') {
        const token = process.env.TUNNEL_TOKEN;
        process.stdout.write(token.slice(0, 4));
        setTimeout(() => process.stdout.write(`${token.slice(4)}\n`), 5);
    }
    if (message === 'request') {
        active = true;
        http.get(`http://[::1]:${process.env.FIXTURE_APP_PORT}/slow`, (response) => {
            let body = '';
            response.on('data', (chunk) => { body += chunk; });
            response.on('end', () => {
                active = false;
                report('request-finished', { body });
                if (stopping) process.exit(0);
            });
        }).on('error', () => {
            report('request-failed');
            process.exit(1);
        });
    }
    report('command', { command: message });
});

process.on('SIGTERM', () => {
    report('sigterm');
    if (ignoreStop) return;
    stopping = true;
    if (server) server.close(() => process.exit(0));
    else if (!active) process.exit(0);
});
