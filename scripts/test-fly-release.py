"""Offline release contract tests; Fly CLI is the external boundary."""
import importlib.util
import io
from copy import deepcopy
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import socket
import sys
import threading
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('release', ROOT / 'scripts/fly-release.py')


def machine(id, region, group='app'):
    return {'id': id, 'region': region, 'state': 'started', 'instance_id': id + '-v1',
            'image_ref': {'registry': 'registry.fly.io', 'repository': 'jqplay-next', 'digest': 'sha256:' + 'a' * 64},
            'config': {'services': [], 'image': 'registry.fly.io/jqplay-next@sha256:' + 'a' * 64,
                       'metadata': {'fly_platform_version': 'v2', 'fly_process_group': group}}}


class FakeFly:
    def __init__(self):
        self.machines = [machine('aaa', 'iad'), machine('bbb', 'sjc'), machine('ccc', 'iad', 'other')]
        self.events = []
        self.failures = {}
        self.deploy_error = False
        self.concurrent = False
        self.private = True
        self.wrong_image = False
        self.start_error = False
        self.start_stays_stopped = False
        self.after_deploy = lambda target: None
        self.list_changes = {}
        self.list_calls = 0

    def run(self, args, **kwargs):
        command = args[1:]
        self.events.append(command)
        if command[:2] == ['machine', 'list']:
            self.list_calls += 1
            if self.list_calls in self.list_changes:
                self.list_changes[self.list_calls](self.machines)
            output = json.dumps(self.machines)
        elif command[:2] == ['machine', 'exec']:
            id = command[2]
            target = next(m for m in self.machines if m['id'] == id)
            if target['state'] != 'started':
                raise subprocess.CalledProcessError(1, args, output='Machine is not started')
            failures = self.failures.get(id, [])
            result = failures.pop(0) if failures else {'exit_code': 0, 'stdout': 'jqplay-ready\n', 'stderr': ''}
            output = json.dumps(result)
        elif command[:2] == ['machine', 'start']:
            if self.start_error:
                raise subprocess.CalledProcessError(1, args, output='opaque CLI output')
            target = next(m for m in self.machines if m['id'] == command[2])
            if not self.start_stays_stopped:
                target['state'] = 'started'
            output = ''
        elif command[0] == 'deploy':
            id = command[command.index('--only-machines') + 1]
            if self.deploy_error:
                raise subprocess.CalledProcessError(1, args, output='opaque CLI output')
            target = next(m for m in self.machines if m['id'] == id)
            target['instance_id'] += '-new'
            target['config']['services'] = [] if self.private else [{'ports': [{'port': 443}]}]
            target['config']['env'] = {}
            # Fly's shouldSkipLaunch preserves a stopped/suspended target.
            target['config']['image'] = command[command.index('--image') + 1]
            if not self.wrong_image:
                target['image_ref']['digest'] = command[command.index('--image') + 1].split('@')[1]
            if self.concurrent:
                self.machines[1]['instance_id'] += '-concurrent'
            self.after_deploy(target)
            output = ''
        else:
            raise AssertionError(command)
        return subprocess.CompletedProcess(args, 0, output, '')

    @property
    def deployed(self):
        return [e[e.index('--only-machines') + 1] for e in self.events if e[0] == 'deploy']

    @property
    def started(self):
        return [e[2] for e in self.events if e[:2] == ['machine', 'start']]


class ReleaseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not Path(SPEC.origin).exists():
            return
        cls.release = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(cls.release)

    def setUp(self):
        self.assertTrue(Path(SPEC.origin).exists(), 'Private release entry point is missing')
        self.fly = FakeFly()
        self.run_patch = patch.object(self.release.subprocess, 'run', self.fly.run)
        self.run_patch.start()
        self.addCleanup(self.run_patch.stop)
        self.sleep_patch = patch.object(self.release.time, 'sleep')
        self.sleep_patch.start()
        self.addCleanup(self.sleep_patch.stop)

    def rollout(self):
        self.release.release('registry.fly.io/jqplay-next@sha256:' + 'b' * 64)

    def test_private_config_has_health_without_public_service_or_overlap(self):
        config = self.release.load_config()
        self.assertNotIn('http_service', config)
        self.assertFalse(config.get('services'))
        self.assertNotIn('TUNNEL_FAILURE_POLICY', config.get('env', {}))
        self.assertEqual(config['checks']['app']['port'], 3000)
        self.assertEqual(config['checks']['app']['path'], '/api/health')

    def test_updates_only_two_app_replicas_after_sibling_and_target_readiness(self):
        self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa', 'bbb'])
        self.assertEqual(self.fly.started, [])
        deploys = [e for e in self.fly.events if e[0] == 'deploy']
        for command in deploys:
            self.assertIn('--no-public-ips', command)
            self.assertIn('--update-only', command)
            self.assertIn('--ha=false', command)
            self.assertEqual(command[command.index('--strategy') + 1], 'rolling')
            self.assertEqual(command[command.index('--deploy-retries') + 1], '0')
        self.assertNotIn('--skip-release-command', deploys[0])
        self.assertIn('--skip-release-command', deploys[1])
        first = self.fly.events.index(deploys[0])
        second = self.fly.events.index(deploys[1])
        self.assertTrue(any(e[:3] == ['machine', 'exec', 'bbb'] for e in self.fly.events[:first]))
        self.assertTrue(any(e[:3] == ['machine', 'exec', 'aaa'] for e in self.fly.events[first + 1:second]))

    def test_real_fly_success_omits_zero_exit_code(self):
        self.fly.failures = {id: [{'stdout': 'jqplay-ready\n'}] * 20 for id in ['aaa', 'bbb']}
        self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa', 'bbb'])

    def test_sibling_must_still_be_ready_immediately_before_first_update(self):
        self.fly.failures['bbb'] = [{'exit_code': 0, 'stdout': 'jqplay-ready\n'}] + [
            {'exit_code': 1, 'stdout': ''}] * 100
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.rollout()
        self.assertEqual(self.fly.deployed, [])

    def test_remote_exit_failure_halts_before_second_machine(self):
        # The CLI still returns zero, so inspecting only its status loses the gate.
        self.fly.failures['aaa'] = [{'exit_code': 0, 'stdout': 'jqplay-ready\n'}] + [
            {'exit_code': 1, 'stdout': 'jqplay-ready\n', 'stderr': ''}] * 100
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])
        self.assertEqual(sum(e[:3] == ['machine', 'exec', 'aaa'] for e in self.fly.events), 13)

    def test_missing_probe_payload_halts_even_with_zero_remote_exit(self):
        self.fly.failures['aaa'] = [{'exit_code': 0, 'stdout': 'jqplay-ready\n'}] + [
            {'exit_code': 0, 'stdout': '', 'stderr': ''}] * 100
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])

    def test_transient_failure_retries_readiness_without_redeploy(self):
        self.fly.failures['aaa'] = [{'exit_code': 0, 'stdout': 'jqplay-ready\n'},
                                    {'exit_code': 1, 'stdout': ''},
                                    {'exit_code': 0, 'stdout': 'jqplay-ready\n'}]
        self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa', 'bbb'])
        self.release.time.sleep.assert_called()

    def test_repairs_unhealthy_replica_first_on_retry(self):
        self.fly.failures['bbb'] = [{'exit_code': 1, 'stdout': ''}]
        self.rollout()
        self.assertEqual(self.fly.deployed, ['bbb', 'aaa'])

    def test_interrupted_release_repairs_failed_target_before_healthy_sibling(self):
        self.fly.failures['aaa'] = [{'stdout': 'jqplay-ready'}] + [{'exit_code': 1}] * 12
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])
        sibling = deepcopy(self.fly.machines[1])
        self.fly.failures['aaa'] = [{'exit_code': 1}]
        self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa', 'aaa', 'bbb'])
        self.assertEqual(self.fly.started, [])
        self.assertEqual(sibling['image_ref']['digest'], 'sha256:' + 'a' * 64)
        self.assertEqual(self.fly.machines[1]['image_ref']['digest'], 'sha256:' + 'b' * 64)

    def test_never_updates_when_both_replicas_are_unhealthy(self):
        for id in ['aaa', 'bbb']:
            self.fly.failures[id] = [{'exit_code': 1}] * 100
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.rollout()
        self.assertEqual(self.fly.deployed, [])

    def test_cli_failure_halts_without_retrying_mutation(self):
        self.fly.deploy_error = True
        with self.assertRaises(RuntimeError):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])

    def test_concurrent_change_halts_before_second_machine(self):
        self.fly.concurrent = True
        with self.assertRaisesRegex(RuntimeError, 'changed'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])

    def test_success_with_old_image_halts_before_second_machine(self):
        self.fly.wrong_image = True
        with self.assertRaisesRegex(RuntimeError, 'image'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])

    def test_deployed_image_must_still_belong_to_app_registry(self):
        for replacement in [{'registry': 'evil.example'}, {'repository': 'other'}]:
            with self.subTest(replacement=replacement):
                self.fly.__init__()
                self.fly.after_deploy = lambda target: target['image_ref'].update(replacement)
                with self.assertRaisesRegex(RuntimeError, 'immutable'):
                    self.rollout()
                self.assertEqual(self.fly.deployed, ['aaa'])
                self.assertEqual(self.fly.started, [])

    def test_public_result_halts_before_second_machine(self):
        self.fly.private = False
        with self.assertRaisesRegex(RuntimeError, 'private'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])

    def test_invalid_inventory_cannot_mutate_any_machine(self):
        for machines in [self.fly.machines[:1], self.fly.machines + [machine('ddd', 'sjc')],
                         [machine('aaa', 'iad'), machine('bbb', 'lhr')]]:
            with self.subTest(machines=machines):
                self.fly.machines = machines
                with self.assertRaises(RuntimeError):
                    self.rollout()
                self.assertEqual(self.fly.deployed, [])

    def test_normal_release_refuses_public_or_partial_transition(self):
        for count in [1, 2]:
            with self.subTest(count=count):
                for machine in self.fly.machines[:count]:
                    machine['config']['services'] = [{'ports': [{'port': 443}]}]
                with self.assertRaisesRegex(RuntimeError, 'Public listeners'):
                    self.rollout()
                self.assertEqual(self.fly.deployed, [])
                self.assertEqual(self.fly.started, [])

    def test_retired_cli_flag_is_rejected_without_machine_access(self):
        for args in [['--withdraw-one'],
                     ['--withdraw-one', '--image', 'registry.fly.io/jqplay-next@sha256:' + 'b' * 64], []]:
            with self.subTest(args=args), patch.object(sys, 'argv', ['fly-release.py', *args]), patch.object(sys, 'stderr', io.StringIO()):
                with self.assertRaises(SystemExit) as result:
                    self.release.main()
                self.assertEqual(result.exception.code, 2)
                self.assertEqual(self.fly.events, [])

    def prepare_stopped_release(self, state='stopped'):
        self.fly.__init__()
        self.fly.machines[1]['state'] = state
        return deepcopy(self.fly.machines[0])

    def test_stopped_or_suspended_retry_starts_updated_target_before_continuing_release(self):
        for state in ['stopped', 'suspended']:
            with self.subTest(state=state):
                self.fly.__init__()
                self.fly.machines[1]['state'] = state
                self.rollout()
                self.assertEqual(self.fly.deployed, ['bbb', 'aaa'])
                self.assertEqual(self.fly.started, ['bbb'])
                self.assertTrue(all(m['state'] == 'started' for m in self.fly.machines[:2]))
                self.assertTrue(all(m['image_ref']['digest'] == 'sha256:' + 'b' * 64
                                    for m in self.fly.machines[:2]))

    def test_stopped_retry_recovers_target_after_fresh_sibling_gate_before_next_deploy(self):
        for state in ['stopped', 'suspended']:
            with self.subTest(state=state):
                self.prepare_stopped_release(state)
                self.rollout()
                self.assertEqual(self.fly.deployed, ['bbb', 'aaa'])
                self.assertEqual(self.fly.started, ['bbb'])
                self.assertEqual(self.fly.machines[1]['state'], 'started')
                self.assertFalse(self.fly.machines[1]['config']['services'])
                deploy = next(i for i, e in enumerate(self.fly.events) if e[0] == 'deploy')
                start = self.fly.events.index(['machine', 'start', 'bbb', '--app', 'jqplay-next'])
                self.assertLess(deploy, start)
                self.assertIn(['machine', 'list', '--json', '--app', 'jqplay-next'],
                              self.fly.events[deploy + 1:start])
                self.assertTrue(any(e[:3] == ['machine', 'exec', 'aaa']
                                    for e in self.fly.events[deploy + 1:start]))

    def test_stopped_recovery_never_starts_after_deploy_failure(self):
        sibling = self.prepare_stopped_release()
        self.fly.deploy_error = True
        with self.assertRaises(RuntimeError):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['bbb'])
        self.assertEqual(self.fly.started, [])
        self.assertEqual(self.fly.machines[0], sibling)

    def test_stopped_recovery_rejects_wrong_config_or_image_before_start(self):
        changes = [
            lambda m: m['config'].update(services=[{'ports': [{'port': 443}]}]),
            lambda m: m['config'].update(env={'TUNNEL_FAILURE_POLICY': 'public-overlap'}),
            lambda m: m['config'].update(image='registry.fly.io/jqplay-next@sha256:' + 'a' * 64),
            lambda m: m['image_ref'].update(digest='sha256:' + 'a' * 64),
        ]
        for change in changes:
            with self.subTest(change=changes.index(change)):
                sibling = self.prepare_stopped_release()
                self.fly.after_deploy = change
                with self.assertRaisesRegex(RuntimeError, 'private|image'):
                    self.rollout()
                self.assertEqual(self.fly.deployed, ['bbb'])
                self.assertEqual(self.fly.started, [])
                self.assertEqual(self.fly.machines[0], sibling)

    def test_stopped_recovery_accepts_same_digest_with_resolved_image_tag(self):
        self.prepare_stopped_release()
        self.fly.after_deploy = lambda m: m['config'].update(
            image='registry.fly.io/jqplay-next:deployment-123@sha256:' + 'b' * 64)
        self.rollout()
        self.assertEqual(self.fly.deployed, ['bbb', 'aaa'])
        self.assertEqual(self.fly.started, ['bbb'])

    def test_stopped_recovery_rejects_ambiguous_or_wrong_configured_reference(self):
        for image in [
            'registry.fly.io/jqplay-next:latest',
            'registry.fly.io/jqplay-next:deployment-123@sha256:' + 'a' * 64,
            'registry.fly.io/other:deployment-123@sha256:' + 'b' * 64,
            'evil.example/jqplay-next:deployment-123@sha256:' + 'b' * 64,
            'registry.fly.io/jqplay-next:bad@tag@sha256:' + 'b' * 64,
            'registry.fly.io/jqplay-next:@sha256:' + 'b' * 64,
            'registry.fly.io/jqplay-next:-bad@sha256:' + 'b' * 64,
        ]:
            with self.subTest(image=image):
                sibling = self.prepare_stopped_release()
                self.fly.after_deploy = lambda m: m['config'].update(image=image)
                with self.assertRaisesRegex(RuntimeError, 'image'):
                    self.rollout()
                self.assertEqual(self.fly.deployed, ['bbb'])
                self.assertEqual(self.fly.started, [])
                self.assertEqual(self.fly.machines[0], sibling)

    def test_stopped_recovery_rechecks_sibling_health_before_start(self):
        sibling = self.prepare_stopped_release()
        self.fly.failures['aaa'] = [{'stdout': 'jqplay-ready'}] * 2 + [{'exit_code': 1}] * 100
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['bbb'])
        self.assertEqual(self.fly.started, [])
        self.assertEqual(self.fly.machines[0], sibling)

    def test_stopped_recovery_refuses_inventory_drift_before_start(self):
        for listing, target in [(3, 0), (4, 0), (4, 1)]:
            with self.subTest(listing=listing, target=target):
                self.prepare_stopped_release()
                self.fly.list_changes[listing] = lambda machines: machines[target].update(instance_id='changed')
                with self.assertRaisesRegex(RuntimeError, 'changed'):
                    self.rollout()
                self.assertEqual(self.fly.deployed, ['bbb'])
                self.assertEqual(self.fly.started, [])

    def test_stopped_recovery_requires_stopped_state_in_fresh_inventory(self):
        self.prepare_stopped_release()
        self.fly.list_changes[4] = lambda machines: machines[1].update(state='stopping')
        with self.assertRaises(RuntimeError):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['bbb'])
        self.assertEqual(self.fly.started, [])

    def test_stopped_recovery_start_failure_is_not_retried(self):
        sibling = self.prepare_stopped_release()
        self.fly.start_error = True
        with self.assertRaisesRegex(RuntimeError, 'Fly machine failed'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['bbb'])
        self.assertEqual(self.fly.started, ['bbb'])
        self.assertEqual(self.fly.machines[0], sibling)

    def test_stopped_recovery_requires_readiness_after_accepted_start_without_restarting(self):
        for stays_stopped in [True, False]:
            with self.subTest(stays_stopped=stays_stopped):
                sibling = self.prepare_stopped_release()
                self.fly.start_stays_stopped = stays_stopped
                self.fly.failures['bbb'] = [{'exit_code': 1}] * 100
                with self.assertRaisesRegex(RuntimeError, 'ready'):
                    self.rollout()
                self.assertEqual(self.fly.deployed, ['bbb'])
                self.assertEqual(self.fly.started, ['bbb'])
                self.assertEqual(self.fly.machines[0], sibling)

    def test_failed_first_deploy_does_not_start_previously_running_target(self):
        self.fly.after_deploy = lambda target: target.update(state='stopped')
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.rollout()
        self.assertEqual(self.fly.deployed, ['aaa'])
        self.assertEqual(self.fly.started, [])

    def test_requested_image_requires_immutable_app_digest(self):
        for image in ['evil.example/image@sha256:' + 'a' * 64,
                      'registry.fly.io/other@sha256:' + 'a' * 64,
                      'registry.fly.io/jqplay-next:latest',
                      'registry.fly.io/jqplay-next@sha256:' + 'a' * 63,
                      'registry.fly.io/jqplay-next@sha256:' + 'A' * 64]:
            with self.subTest(image=image):
                with self.assertRaisesRegex(RuntimeError, 'immutable'):
                    self.release.release(image)
                self.assertEqual(self.fly.deployed, [])
                self.assertEqual(self.fly.started, [])


def resolver_command():
    """Read the actual workflow shell entry point, including its output wiring."""
    workflow = (ROOT / '.github/workflows/release.yaml').read_text()
    command = re.search(r'      - name: Resolve pushed image digest\n.*?        run: \|\n((?:          [^\n]*\n)+)',
                        workflow, re.DOTALL).group(1)
    command = '\n'.join(line[10:] for line in command.splitlines())
    return command


class ResolveImageTest(unittest.TestCase):
    """Execute the workflow's resolver with only Docker's registry boundary faked."""
    INDEX = 'sha256:efec5319d8f197d3f3b68934eb6882441208972c8a7d1ffe7950de9b9230cf2f'
    RUNTIME = 'sha256:bd8e72205d23b2fcfaae1eff51e4d9270d64dd909b36055943d3bfbbdef2678c'
    REPO = 'registry.fly.io/jqplay-next'
    OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
    OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
    DOCKER_INDEX = 'application/vnd.docker.distribution.manifest.list.v2+json'
    DOCKER_MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json'

    def setUp(self):
        self.index = {'schemaVersion': 2, 'mediaType': self.OCI_INDEX, 'manifests': [
            {'mediaType': self.OCI_MANIFEST, 'digest': self.RUNTIME, 'size': 2194,
             'platform': {'architecture': 'amd64', 'os': 'linux'}},
            {'mediaType': self.OCI_MANIFEST, 'digest': 'sha256:' + 'c' * 64, 'size': 566,
             'annotations': {'vnd.docker.reference.digest': self.RUNTIME,
                             'vnd.docker.reference.type': 'attestation-manifest'},
             'platform': {'architecture': 'unknown', 'os': 'unknown'}},
        ]}
        self.manifest = {'schemaVersion': 2, 'mediaType': self.OCI_MANIFEST,
                         'config': {'mediaType': 'application/vnd.oci.image.config.v1+json',
                                    'digest': 'sha256:' + 'd' * 64, 'size': 1200},
                         'layers': [{'mediaType': 'application/vnd.oci.image.layer.v1.tar+gzip',
                                     'digest': 'sha256:' + 'e' * 64, 'size': 1000}]}
        self.config = {'architecture': 'amd64', 'os': 'linux', 'config': {},
                       'rootfs': {'type': 'layers', 'diff_ids': ['sha256:' + 'f' * 64]}}

    def resolve(self, refs=None, single=False, registry_error=False):
        import os
        import tempfile
        command = resolver_command()
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            fixtures = {
                'refs': refs if refs is not None else [self.REPO + '@' + self.INDEX],
                'raw': {self.REPO + '@' + self.INDEX: self.manifest if single else self.index,
                        self.REPO + '@' + self.RUNTIME: self.manifest},
                'config': self.config, 'registry_error': registry_error,
            }
            (directory / 'fixtures.json').write_text(json.dumps(fixtures))
            docker = directory / 'docker'
            docker.write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(os.environ['FIXTURE_DIRECTORY'])
fixtures = json.loads((root / 'fixtures.json').read_text())
args = sys.argv[1:]
with (root / 'calls.jsonl').open('a') as calls:
    calls.write(json.dumps(args) + '\\n')
if args == ['image', 'inspect', '--format', '{{json .RepoDigests}}', 'registry.fly.io/jqplay-next:fixture-sha']:
    print(json.dumps(fixtures['refs']))
elif args[:3] == ['buildx', 'imagetools', 'inspect']:
    if fixtures['registry_error']:
        sys.exit(1)
    if args[3:4] == ['--raw'] and len(args) == 5:
        print(json.dumps(fixtures['raw'][args[4]]))
    elif args[3:5] == ['--format', '{{json .Image}}'] and len(args) == 6:
        assert args[5] in fixtures['raw'], args
        print(json.dumps(fixtures['config']))
    else:
        raise AssertionError(args)
else:
    raise AssertionError(args)
''')
            docker.chmod(0o755)
            output = directory / 'output'
            result = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', command], cwd=ROOT,
                                    env={**os.environ, 'PATH': str(directory) + os.pathsep + os.environ['PATH'],
                                         'FIXTURE_DIRECTORY': str(directory), 'RELEASE_SHA': 'fixture-sha',
                                         'GITHUB_OUTPUT': str(output)}, text=True, capture_output=True, timeout=15)
            calls = [json.loads(line) for line in (directory / 'calls.jsonl').read_text().splitlines()]
            return result, output.read_text() if output.exists() else '', calls

    def test_attested_index_resolves_runtime_from_immutable_registry_reference(self):
        result, output, calls = self.resolve()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(output, 'image=' + self.REPO + '@' + self.RUNTIME + '\n')
        self.assertEqual(calls[1:], [
            ['buildx', 'imagetools', 'inspect', '--raw', self.REPO + '@' + self.INDEX],
            ['buildx', 'imagetools', 'inspect', '--raw', self.REPO + '@' + self.RUNTIME],
            ['buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', self.REPO + '@' + self.RUNTIME],
        ])

    def test_docker_manifest_list_selects_runtime(self):
        self.index['mediaType'] = self.DOCKER_INDEX
        self.index['manifests'][0]['mediaType'] = self.DOCKER_MANIFEST
        self.manifest['mediaType'] = self.DOCKER_MANIFEST
        self.manifest['config']['mediaType'] = 'application/vnd.docker.container.image.v1+json'
        result, output, _ = self.resolve()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(output, 'image=' + self.REPO + '@' + self.RUNTIME + '\n')

    def test_single_oci_and_docker_manifest_keep_pushed_digest(self):
        for media_type in [self.OCI_MANIFEST, self.DOCKER_MANIFEST]:
            with self.subTest(media_type=media_type):
                self.manifest['mediaType'] = media_type
                result, output, _ = self.resolve(single=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(output, 'image=' + self.REPO + '@' + self.INDEX + '\n')

    def test_missing_ambiguous_wrong_platform_and_attestation_candidates_fail_closed(self):
        runtime, attestation = deepcopy(self.index['manifests'])
        for descriptors in [[], [attestation], [runtime, runtime],
                            [{**runtime, 'platform': {'os': 'linux', 'architecture': 'arm64'}}],
                            [{**runtime, 'platform': {'os': 'windows', 'architecture': 'amd64'}}],
                            [{**runtime, 'platform': {'os': 'linux', 'architecture': 'amd64', 'variant': 'v3'}}],
                            [{**attestation, 'platform': runtime['platform']}],
                            [{**runtime, 'digest': 'sha256:invalid'}],
                            [{**runtime, 'mediaType': self.OCI_INDEX}]]:
            with self.subTest(descriptors=descriptors):
                self.index['manifests'] = descriptors
                result, output, _ = self.resolve()
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(output, '')

    def test_invalid_or_ambiguous_pushed_references_fail_before_registry_access(self):
        for refs in [[], {}, [1], [self.REPO + '@' + self.INDEX] * 2,
                     ['evil.example/app@' + self.INDEX], [self.REPO + ':latest'],
                     [self.REPO + '@sha256:' + 'A' * 64],
                     [self.REPO + '@' + self.INDEX, 'evil.example/app@' + self.INDEX]]:
            with self.subTest(refs=refs):
                result, output, calls = self.resolve(refs=refs)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(output, '')
                self.assertEqual(len(calls), 1)

    def test_wrong_runtime_config_platform_fails_for_index_and_single_manifest(self):
        for single in [False, True]:
            for config in [{'os': 'linux', 'architecture': 'arm64'},
                           {'os': 'windows', 'architecture': 'amd64'},
                           {'os': 'unknown', 'architecture': 'unknown'}, {}]:
                with self.subTest(single=single, config=config):
                    self.config = config
                    result, output, _ = self.resolve(single=single)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(output, '')

    def test_registry_failure_and_non_runnable_child_fail_closed(self):
        result, output, _ = self.resolve(registry_error=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(output, '')
        original = deepcopy(self.manifest)
        for mutation in [{'schemaVersion': 1}, {'mediaType': self.OCI_INDEX},
                         {'config': {'mediaType': 'application/vnd.in-toto+json'}},
                         {'config': {**original['config'], 'digest': 'not-a-digest'}},
                         {'layers': None}]:
            with self.subTest(mutation=mutation):
                self.manifest = {**original, **mutation}
                result, output, _ = self.resolve()
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(output, '')


class ProbeTest(unittest.TestCase):
    def test_real_node_probe_requires_app_and_connected_tunnel(self):
        release = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(release)
        responses = {3000: (200, {'status': 'ok'}),
                     2000: (200, {'status': 200, 'readyConnections': 4})}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                expected_path = '/api/health' if self.server.server_port == 3000 else '/ready'
                status, body = responses[self.server.server_port] if self.path == expected_path else (404, {})
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def log_message(self, *args):
                pass

        class IPv6Server(ThreadingHTTPServer):
            address_family = socket.AF_INET6

        servers = [IPv6Server(('::1', 3000), Handler), ThreadingHTTPServer(('127.0.0.1', 2000), Handler)]
        for server in servers:
            threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            cases = [
                (200, {'status': 'ok'}, 200, {'status': 200, 'readyConnections': 4}, 0),
                (503, {'status': 'ok'}, 200, {'status': 200, 'readyConnections': 4}, 1),
                (200, {'status': 'bad'}, 200, {'status': 200, 'readyConnections': 4}, 1),
                (200, {'status': 'ok'}, 503, {'status': 503, 'readyConnections': 0}, 1),
                (200, {'status': 'ok'}, 200, {'status': 200, 'readyConnections': 0}, 1),
                (200, {'status': 'ok'}, 200, {}, 1),
                (302, {}, 200, {'status': 200, 'readyConnections': 4}, 1),
            ]
            for app_status, app_body, tunnel_status, tunnel_body, expected in cases:
                with self.subTest(app=app_body, tunnel=tunnel_body, status=(app_status, tunnel_status)):
                    responses[3000] = (app_status, app_body)
                    responses[2000] = (tunnel_status, tunnel_body)
                    result = subprocess.run(['node', '--input-type=module', '-e', release.PROBE],
                                            text=True, capture_output=True, timeout=10)
                    self.assertEqual(result.returncode, expected, result.stderr)
                    self.assertEqual(result.stdout.strip(), 'jqplay-ready' if expected == 0 else '')
        finally:
            for server in servers:
                server.shutdown()
                server.server_close()


if __name__ == '__main__':
    unittest.main()
