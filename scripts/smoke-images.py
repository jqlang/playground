#!/usr/bin/env python3
"""Offline container smoke checks. --fixture skips the resource-heavy Next build."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import tomllib
import uuid

ROOT = Path(__file__).resolve().parent.parent
PREFIX = f"jqplay-smoke-{uuid.uuid4().hex[:10]}"


def run(*args, check=True, env=None):
    result = subprocess.run(args, cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if check and result.returncode:
        raise RuntimeError(f"{' '.join(args)}\n{result.stdout}")
    return result


def build(context, tag, *args):
    print(f'Building {tag}', flush=True)
    result = run('docker', 'build', '--progress=plain', '-t', tag, *args, str(context))
    print(f"Built {tag}", flush=True)
    return result.stdout


def container(image, *args, check=True):
    return run('docker', 'run', '--rm', '--network=none', image, *args, check=check)


def verify(image, fly=False, policy=None, shutdown=False):
    version = container(image, 'node', 'node_modules/prisma/build/index.js', '--version').stdout
    assert 'prisma' in version and '[supervisor]' not in version, version
    if fly:
        container(image, 'node', '-e', "new (require('crypto').X509Certificate)(require('fs').readFileSync('/etc/ssl/certs/ca-certificates.crt'))")
        version = container(image, '/usr/local/bin/cloudflared', '--version').stdout
        assert '2026.12.0' in version, version
        print(version.strip(), flush=True)
        container(image, 'node', '-e', "const elf=require('fs').readFileSync('/usr/local/bin/cloudflared');if(elf.readUInt16LE(18)!==({x64:62,arm64:183}[process.arch]))process.exit(1)")
        missing = container(image, check=False)
        assert missing.returncode == 1 and 'TUNNEL_TOKEN' in missing.stdout, missing.stdout
    else:
        container(image, 'node', '-e', "if(require('fs').existsSync('/usr/local/bin/cloudflared'))process.exit(1)")

    # The real Fly CMD gets an intentionally invalid fixture token and no network.
    # The default CMD keeps its original environment and an internal-only network.
    name = f'{PREFIX}-health'
    if policy is None:
        policy = tomllib.loads((ROOT / 'fly.toml').read_text()).get('env', {}).get('TUNNEL_FAILURE_POLICY', '')
    environment = ['--env', 'TUNNEL_TOKEN', '--env', 'TUNNEL_FAILURE_POLICY'] if fly else []
    run('docker', 'run', '-d', '--name', name, '--network', 'none' if fly else PREFIX,
        *environment, image, env={**os.environ, 'TUNNEL_TOKEN': 'offline-invalid-fixture-token', 'TUNNEL_FAILURE_POLICY': policy})
    try:
        hosts = "['127.0.0.1', '[::1]']" if fly else "[process.env.HOSTNAME]"
        probe = f"const hosts = {hosts};" + """
        for (const host of hosts) {
            const r = await fetch(`http://${host}:3000/api/health`, {signal: AbortSignal.timeout(2000)});
            if (r.status !== 200 || (await r.json()).status !== 'ok') process.exit(1);
        }
        """
        for _ in range(30):
            result = run('docker', 'exec', name, 'node', '--input-type=module', '-e', probe, check=False)
            if result.returncode == 0:
                break
            time.sleep(1)
        else:
            raise AssertionError(run('docker', 'logs', name).stdout + result.stdout)
        if fly and shutdown:
            run('docker', 'stop', '--time', '60', name)
            assert run('docker', 'inspect', '--format', '{{.State.ExitCode}}', name).stdout.strip() == '0'
        elif fly:
            # Private config and a stale overlap value must both exit after
            # bounded connector restarts. An offline fixture can never connect to a real tunnel.
            for _ in range(90):
                if run('docker', 'inspect', '--format', '{{.State.Running}}', name).stdout.strip() == 'false':
                    break
                time.sleep(1)
            else:
                raise AssertionError('Private replica did not exit after connector failure')
            logs = run('docker', 'logs', name).stdout
            assert 'Connector repeatedly exited; restarting replica' in logs, logs
            assert run('docker', 'inspect', '--format', '{{.State.ExitCode}}', name).stdout.strip() == '1'
            assert 'offline-invalid-fixture-token' not in logs, logs
    finally:
        run('docker', 'rm', '-f', name, check=False)
    behavior = 'graceful shutdown' if shutdown else f'bounded failure (policy={policy!r})'
    print(f'Passed {"Fly IPv4/IPv6, CA, binary, credentials, Prisma and " + behavior if fly else "default environment health and Prisma"}: {image}', flush=True)


def fixture_build(context):
    # Replace only the expensive app build. Both images still use the Dockerfile's
    # actual runtime, Fly and final selfhost stages, with the real pinned connector
    # and a complete Prisma CLI. Full mode builds the app from source as well.
    dockerfile = context / 'Dockerfile'
    source = dockerfile.read_text()
    before, build_marker, rest = source.partition('FROM base AS build')
    _, runtime_marker, after = rest.partition('FROM base AS runtime')
    assert build_marker and runtime_marker, 'Expected app build and runtime stages'
    prisma_version = json.loads((context / 'package-lock.json').read_text())['packages']['node_modules/prisma']['version']
    dockerfile.write_text(before + f'''FROM base AS build
RUN apt-get update -qq && apt-get install -y --no-install-recommends openssl ca-certificates
RUN npm install --prefix /prisma-cli --no-audit --no-fund prisma@{prisma_version}
RUN mkdir -p /app/.next/standalone /app/.next/static /app/public
COPY smoke-server.cjs /app/.next/standalone/server.js
COPY prisma /app/prisma
COPY prisma.config.ts /app/prisma.config.ts

''' + runtime_marker + after)
    (context / 'smoke-server.cjs').write_text("require('http').createServer((q,s)=>{s.setHeader('Content-Type','application/json');s.end(JSON.stringify({status:'ok'}))}).listen(3000,process.env.HOSTNAME || '::');")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixture', action='store_true')
    fixture = parser.parse_args().fixture
    tags = [f'{PREFIX}:{kind}' for kind in ['default', 'fly']]
    default, fly = tags
    with tempfile.TemporaryDirectory(prefix='jqplay-images-') as directory:
        temp = Path(directory)
        os.environ['BUILDX_CONFIG'] = str(temp / 'buildx')
        context = temp / 'source'
        context.mkdir()
        # Never send private worktree scratch, local env or credentials to Docker.
        for name in run('git', 'ls-files', '-z').stdout.split('\0'):
            if name and (ROOT / name).is_file():
                destination = context / name
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, destination)
        run('docker', 'network', 'create', '--internal', PREFIX)
        try:
            if fixture:
                fixture_build(context)
            node_version = (ROOT / '.node-version').read_text().strip()
            log = build(context, default, '--build-arg', f'NODE_VERSION={node_version}')
            assert 'cloudflare/cloudflared' not in log, 'Default build resolved the provider-only stage'
            build(context, fly, '--target', 'fly', '--build-arg', f'NODE_VERSION={node_version}')
            verify(default)
            verify(fly, fly=True, shutdown=True)
            verify(fly, fly=True)
            verify(fly, fly=True, policy='public-overlap')
        finally:
            run('docker', 'image', 'rm', *tags, check=False)
            run('docker', 'network', 'rm', PREFIX, check=False)


if __name__ == '__main__':
    main()
