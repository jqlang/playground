#!/usr/bin/env python3
"""Hosted Linux proof of the release resolver against a local attested BuildKit image.

Only a disposable loopback registry is written. No Fly credentials or deploys.
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import uuid

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent


def run(*args, **kwargs):
    return subprocess.run(args, cwd=ROOT, check=True, text=True, **kwargs)


def main():
    suffix = uuid.uuid4().hex[:12]
    registry = 'jqplay-resolver-registry-' + suffix
    builder = 'jqplay-resolver-builder-' + suffix
    image = None
    docker = shutil.which('docker')
    with tempfile.TemporaryDirectory(prefix='jqplay-resolver-') as directory:
        directory = Path(directory)
        os.environ['BUILDX_CONFIG'] = str(directory / 'buildx')
        try:
            run(docker, 'run', '-d', '--name', registry, '-p', '127.0.0.1::5000', 'registry:2')
            port = run(docker, 'port', registry, '5000/tcp', capture_output=True).stdout.strip().split(':')[-1]
            repository = f'127.0.0.1:{port}/jqplay-resolver'
            image = repository + ':fixture'
            (directory / 'buildkit.toml').write_text(f'[registry."127.0.0.1:{port}"]\n  http = true\n')
            run(docker, 'buildx', 'create', '--name', builder, '--driver', 'docker-container',
                '--driver-opt', 'network=host', '--config', str(directory / 'buildkit.toml'))
            context = directory / 'context'
            context.mkdir()
            (context / 'Dockerfile').write_text('FROM scratch\nCOPY marker /marker\n')
            (context / 'marker').write_text('private release image resolver smoke\n')
            metadata = directory / 'metadata.json'
            run(docker, 'buildx', 'build', '--builder', builder, '--platform', 'linux/amd64',
                '--provenance=mode=max', '--push', '--metadata-file', str(metadata), '-t', image, str(context))
            digest = json.loads(metadata.read_text())['containerimage.digest']
            raw = run(docker, 'buildx', 'imagetools', 'inspect', '--raw', repository + '@' + digest,
                      capture_output=True).stdout
            index = json.loads(raw)
            runtimes = [m for m in index['manifests'] if m.get('platform') == {'architecture': 'amd64', 'os': 'linux'}]
            attestations = [m for m in index['manifests'] if m.get('annotations', {}).get('vnd.docker.reference.type') == 'attestation-manifest']
            assert len(runtimes) == 1 and attestations, index
            expected = 'registry.fly.io/jqplay-next@' + runtimes[0]['digest']
            run(docker, 'pull', '--platform', 'linux/amd64', image)

            # Exercise the production CLI's unchanged allowlist. This test-only
            # adapter rewrites app references at the Docker boundary to loopback;
            # all manifests/configs come from real Docker and the local registry.
            shim = directory / 'docker'
            shim.write_text('''#!/usr/bin/env python3
import os, subprocess, sys
app = 'registry.fly.io/jqplay-next'
local = os.environ['SMOKE_REPOSITORY']
args = [arg.replace(app + ':fixture-sha', local + ':fixture').replace(app + '@', local + '@') for arg in sys.argv[1:]]
result = subprocess.run([os.environ['SMOKE_DOCKER'], *args], text=True, capture_output=True)
sys.stdout.write(result.stdout.replace(local + '@', app + '@'))
sys.stderr.write(result.stderr)
sys.exit(result.returncode)
''')
            shim.chmod(0o755)
            spec = importlib.util.spec_from_file_location('release_tests', ROOT / 'scripts/test-fly-release.py')
            tests = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(tests)
            command = tests.resolver_command()
            output = directory / 'output'
            run('bash', '-e', '-o', 'pipefail', '-c', command,
                env={**os.environ, 'PATH': str(directory) + os.pathsep + os.environ['PATH'],
                     'SMOKE_DOCKER': docker, 'SMOKE_REPOSITORY': repository,
                     'RELEASE_SHA': 'fixture-sha', 'GITHUB_OUTPUT': str(output)})
            assert output.read_text() == 'image=' + expected + '\n', output.read_text()
            print('Attested BuildKit index resolved to its verified Linux/amd64 runtime using the release workflow')
        finally:
            subprocess.run([docker, 'buildx', 'rm', '--force', builder], cwd=ROOT, check=False)
            if image:
                subprocess.run([docker, 'image', 'rm', image], cwd=ROOT, check=False)
            subprocess.run([docker, 'rm', '-f', registry], cwd=ROOT, check=False)


if __name__ == '__main__':
    main()
