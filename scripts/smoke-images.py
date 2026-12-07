#!/usr/bin/env python3
"""Offline container smoke checks. --fixture skips the resource-heavy Next build."""
import argparse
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


def verify(image, fly=False, overlap=False):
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
    policy = 'public-overlap' if overlap else tomllib.loads((ROOT / 'fly.toml').read_text()).get('env', {}).get('TUNNEL_FAILURE_POLICY', '')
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
        if fly and overlap:
            # Explicitly retain compatibility coverage of the overlap policy past the real connector's
            # five failed starts; public health and shutdown must survive it.
            for _ in range(60):
                logs = run('docker', 'logs', name).stdout
                if 'keeping public app serving during cooldown' in logs:
                    break
                assert run('docker', 'inspect', '--format', '{{.State.Running}}', name).stdout.strip() == 'true', logs
                time.sleep(1)
            else:
                raise AssertionError('Connector never entered overlap cooldown\n' + logs)
            run('docker', 'exec', name, 'node', '--input-type=module', '-e', probe)
            run('docker', 'stop', '--time', '60', name)
            assert run('docker', 'inspect', '--format', '{{.State.ExitCode}}', name).stdout.strip() == '0'
        elif fly:
            # Current private config must fail closed after bounded connector
            # restarts. An offline fixture can never connect to a real tunnel.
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
    print(f'Passed {"Fly IPv4/IPv6, CA, binary, credentials and Prisma" if fly else "default environment health and Prisma"}: {image}', flush=True)


def fingerprint(image):
    # These files must survive wrapping exactly, including the original app/CLI.
    return container(image, 'node', '-e', """
        const fs = require('fs'), crypto = require('crypto');
        for (const p of ['server.js', 'prisma.config.ts', 'prisma/schema.prisma',
                         'node_modules/prisma/build/index.js', '/migration-marker']) {
            console.log(p, crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'));
        }
    """).stdout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixture', action='store_true')
    fixture = parser.parse_args().fixture
    tags = [f'{PREFIX}:{kind}' for kind in ['default', 'fly', 'base', 'wrapped']]
    default, fly, base, wrapped = tags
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
                fixture_context = temp / 'fixture'
                fixture_context.mkdir()
                (fixture_context / 'Dockerfile').write_text('''FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
WORKDIR /app
RUN apt-get update -qq && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install --no-audit --no-fund prisma@7.10.1
# Model an existing runtime without a system CA bundle.
RUN rm /etc/ssl/certs/ca-certificates.crt
COPY . .
CMD ["node", "server.js"]
''')
                (fixture_context / 'server.js').write_text("require('http').createServer((q,s)=>{s.setHeader('Content-Type','application/json');s.end(JSON.stringify({status:'ok'}))}).listen(3000,process.env.HOSTNAME || '::');")
                shutil.copy2(ROOT / 'prisma.config.ts', fixture_context)
                shutil.copytree(ROOT / 'prisma', fixture_context / 'prisma')
                build(fixture_context, default)
            else:
                log = build(context, default, '--build-arg', f"NODE_VERSION={(ROOT / '.node-version').read_text().strip()}")
                assert 'cloudflare/cloudflared' not in log, 'Default build resolved the provider-only stage'
                build(context, fly, '--target', 'fly', '--build-arg', f"NODE_VERSION={(ROOT / '.node-version').read_text().strip()}")
                verify(fly, fly=True, overlap=True)
                verify(fly, fly=True)
            verify(default)

            # A distinct base proves that the override uses the supplied contents.
            base_context = temp / 'base'
            base_context.mkdir()
            (base_context / 'Dockerfile').write_text(f'FROM {default}\nCOPY migration-marker /migration-marker\n')
            (base_context / 'migration-marker').write_text('existing-runtime-preserved\n')
            build(base_context, base)
            minimal = temp / 'minimal'
            (minimal / 'scripts').mkdir(parents=True)
            shutil.copy2(ROOT / 'Dockerfile', minimal)
            shutil.copy2(ROOT / 'scripts/fly-start.mjs', minimal / 'scripts')
            # Missing source AND an invalid Node tag force a failure if build/runtime
            # is accidentally evaluated while wrapping the existing image.
            build(minimal, wrapped, '--target', 'fly', '--build-arg', f'FLY_RUNTIME_IMAGE={base}',
                  '--build-arg', 'NODE_VERSION=source-build-must-be-skipped')
            assert fingerprint(base) == fingerprint(wrapped), 'Wrapping changed the supplied runtime'
            verify(wrapped, fly=True, overlap=True)
            verify(wrapped, fly=True)
            print('Passed override preservation and source-build exclusion', flush=True)
        finally:
            run('docker', 'image', 'rm', *tags, check=False)
            run('docker', 'network', 'rm', PREFIX, check=False)


if __name__ == '__main__':
    main()
