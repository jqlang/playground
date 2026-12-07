#!/usr/bin/env python3
"""Roll out the two private replicas. Run through Release's concurrency group."""
import argparse
import json
from pathlib import Path
import re
import shlex
import subprocess
import time
import tomllib

ROOT = Path(__file__).resolve().parent.parent
APP = 'jqplay-next'
READY = 'jqplay-ready'
# Inline so the first private deploy works with the already-running image.
# Fixed read-only loopback requests; no token, environment dump or remote script.
PROBE = """
try {
    const app = await fetch('http://[::1]:3000/api/health', {signal: AbortSignal.timeout(2000), redirect: 'error'});
    if (app.status !== 200 || (await app.json()).status !== 'ok') process.exit(1);
    const tunnel = await fetch('http://127.0.0.1:2000/ready', {signal: AbortSignal.timeout(2000), redirect: 'error'});
    const body = await tunnel.json();
    if (tunnel.status !== 200 || body.status !== 200 || !(body.readyConnections > 0)) process.exit(1);
    console.log('jqplay-ready');
} catch { process.exit(1); }
"""
PROBE_COMMAND = shlex.join(['node', '--input-type=module', '-e', PROBE])


def fly(*args, timeout=30):
    try:
        return subprocess.run(['flyctl', *args, '--app', APP], cwd=ROOT, check=True,
                              capture_output=True, text=True, timeout=timeout).stdout
    except (subprocess.SubprocessError, OSError):
        # Provider output may contain environment/config. Do not echo it.
        raise RuntimeError(f'Fly {args[0]} failed; rollout stopped') from None


def load_config():
    config = tomllib.loads((ROOT / 'fly.toml').read_text())
    if (config.get('app') != APP or config.get('http_service') or config.get('services')
            or config.get('env', {}).get('TUNNEL_FAILURE_POLICY')):
        raise RuntimeError('Release requires private fly.toml without overlap policy')
    return config


def inventory():
    machines = json.loads(fly('machine', 'list', '--json'))
    replicas = {m['id']: m for m in machines
                if m.get('config', {}).get('metadata', {}).get('fly_process_group') == 'app'
                and m['config']['metadata'].get('fly_platform_version') == 'v2'}
    if (len(replicas) != 2 or {m['region'] for m in replicas.values()} != {'iad', 'sjc'}
            or any(not m.get('instance_id') or not re.fullmatch('[a-f0-9]+', m['id'])
                   for m in replicas.values())):
        raise RuntimeError('Expected exactly two Fly Launch app replicas in iad/sjc')
    return replicas


def ready(id):
    try:
        result = json.loads(fly('machine', 'exec', id, PROBE_COMMAND, '--json', '--timeout', '10', timeout=20))
        # flyctl exits zero on remote failure; its JSON omits exit_code on
        # success. Omission is only accepted alongside the exact probe marker.
        code = result.get('exit_code', 0)
        return (type(code) is int and code == 0
                and result.get('stdout', '').strip() == READY)
    except (RuntimeError, ValueError, AttributeError):
        return False


def wait_ready(id):
    for attempt in range(12):
        if ready(id):
            return
        if attempt < 11:
            time.sleep(5)
    raise RuntimeError(f'Machine {id} did not become ready; remaining replica untouched')


def unchanged(expected, actual, updating=None):
    if expected.keys() != actual.keys() or any(
            m['instance_id'] != actual[id]['instance_id']
            for id, m in expected.items() if id != updating):
        raise RuntimeError('Machine inventory changed during release; rollout stopped')


def machine_image(machine):
    ref = machine.get('image_ref', {})
    image = f"{ref.get('registry')}/{ref.get('repository')}@{ref.get('digest')}"
    if not re.fullmatch(r'registry\.fly\.io/jqplay-next@sha256:[a-f0-9]{64}', image):
        raise RuntimeError('Current image must be an immutable app registry digest')
    return image


def current_image(replicas):
    images = {machine_image(machine) for machine in replicas.values()}
    if len(images) != 1:
        raise RuntimeError('Current images differ; inspect the replicas before recovery')
    return images.pop()


def require_private(machine, states=('started',)):
    if (machine['state'] not in states or machine['config'].get('services')
            or machine['config'].get('env', {}).get('TUNNEL_FAILURE_POLICY')):
        raise RuntimeError(f'Machine {machine["id"]} is not running private configuration; rollout stopped')


def release(image, withdraw_one=False):
    load_config()
    expected = inventory()
    public = any(m['config'].get('services') for m in expected.values())
    if public and not withdraw_one:
        raise RuntimeError('Public listeners remain; use --withdraw-one and verify each transition first')
    if withdraw_one and not public:
        for id, machine in expected.items():
            require_private(machine)
            wait_ready(id)
        unchanged(expected, inventory())
        print('Both replicas are private and ready; no Machines changed', flush=True)
        return
    image = current_image(expected) if withdraw_one else image
    if not re.fullmatch(r'registry\.fly\.io/jqplay-next@sha256:[a-f0-9]{64}', image):
        raise RuntimeError('Image must be an immutable app registry digest')
    ids = sorted(expected, key=lambda id: expected[id]['region'])
    # Repair a failed first attempt even if only its sibling is healthy.
    available = {id: ready(id) for id in ids}
    ids.sort(key=lambda id: (available[id], not bool(expected[id]['config'].get('services')) if withdraw_one else False))
    for index, id in enumerate(ids):
        sibling = next(other for other in ids if other != id)
        wait_ready(sibling)
        unchanged(expected, inventory())
        print(f'Updating {id} ({expected[id]["region"]}); sibling is ready', flush=True)
        args = ['deploy', '--config', str(ROOT / 'fly.toml'), '--image', image,
                '--only-machines', id, '--strategy', 'rolling', '--no-public-ips',
                '--ha=false', '--update-only', '--max-concurrent', '1',
                '--deploy-retries', '0', '--wait-timeout', '5m', '--yes']
        if index:
            args.append('--skip-release-command')
        fly(*args, timeout=900)
        # A retry's stopped/suspended target stays stopped after fly deploy.
        # Start only its verified new configuration, never a failed first deploy.
        if expected[id]['state'] in ('stopped', 'suspended'):
            deployed = inventory()
            unchanged(expected, deployed, updating=id)
            if deployed[id]['state'] in ('stopped', 'suspended'):
                wait_ready(sibling)
                checked = inventory()
                unchanged(deployed, checked)
                machine = checked[id]
                require_private(machine, states=('stopped', 'suspended'))
                # The image resolver may attach a tag to the same digest.
                configured = re.sub(r'^(registry\.fly\.io/jqplay-next):[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@',
                                    r'\1@', machine['config'].get('image', ''))
                if machine_image(machine) != image or configured != image:
                    raise RuntimeError(f'Machine {id} has the wrong image; rollout stopped')
                fly('machine', 'start', id)
        wait_ready(id)
        actual = inventory()
        unchanged(expected, actual, updating=id)
        machine = actual[id]
        require_private(machine)
        if machine_image(machine) != image:
            raise RuntimeError(f'Machine {id} has the wrong image; rollout stopped')
        expected = actual
        print(f'Machine {id} is private, app healthy and tunnel connected', flush=True)
        if withdraw_one:
            print('Stopped after one Machine; verify canonical, legacy redirect and private access before repeating', flush=True)
            return
    print('Both regional replicas are ready', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--image')
    source.add_argument('--withdraw-one', action='store_true',
                        help='Reuse the common running digest, update one Machine, then stop for operator checks')
    args = parser.parse_args()
    try:
        release(args.image, withdraw_one=args.withdraw_one)
    except (RuntimeError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
