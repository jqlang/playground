"""Offline release contract tests; Fly CLI is the external boundary."""
import importlib.util
import json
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

    def run(self, args, **kwargs):
        command = args[1:]
        self.events.append(command)
        if command[:2] == ['machine', 'list']:
            output = json.dumps(self.machines)
        elif command[:2] == ['machine', 'exec']:
            id = command[2]
            failures = self.failures.get(id, [])
            result = failures.pop(0) if failures else {'exit_code': 0, 'stdout': 'jqplay-ready\n', 'stderr': ''}
            output = json.dumps(result)
        elif command[0] == 'deploy':
            id = command[command.index('--only-machines') + 1]
            if self.deploy_error:
                raise subprocess.CalledProcessError(1, args, output='opaque CLI output')
            target = next(m for m in self.machines if m['id'] == id)
            target['instance_id'] += '-new'
            target['config']['services'] = [] if self.private else [{'ports': [{'port': 443}]}]
            target['config']['env'] = {}
            if not self.wrong_image:
                target['image_ref']['digest'] = command[command.index('--image') + 1].split('@')[1]
            if self.concurrent:
                self.machines[1]['instance_id'] += '-concurrent'
            output = ''
        else:
            raise AssertionError(command)
        return subprocess.CompletedProcess(args, 0, output, '')

    @property
    def deployed(self):
        return [e[e.index('--only-machines') + 1] for e in self.events if e[0] == 'deploy']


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
                with self.assertRaisesRegex(RuntimeError, 'withdraw'):
                    self.rollout()
                self.assertEqual(self.fly.deployed, [])

    def test_noop_requires_both_private_replicas_ready_without_overlap(self):
        self.fly.failures['bbb'] = [{'exit_code': 1}] * 100
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.release.release(None, withdraw_one=True)
        self.assertEqual(self.fly.deployed, [])
        self.fly.failures.clear()
        self.fly.machines[1]['config']['env'] = {'TUNNEL_FAILURE_POLICY': 'public-overlap'}
        with self.assertRaisesRegex(RuntimeError, 'private'):
            self.release.release(None, withdraw_one=True)
        self.assertEqual(self.fly.deployed, [])

    def test_withdraws_one_public_listener_per_run_then_is_noop(self):
        for machine in self.fly.machines[:2]:
            machine['config']['services'] = [{'ports': [{'port': 443}]}]
        self.release.release(None, withdraw_one=True)
        self.assertEqual(self.fly.deployed, ['aaa'])
        self.assertTrue(self.fly.machines[1]['config']['services'])
        self.release.release(None, withdraw_one=True)
        self.assertEqual(self.fly.deployed, ['aaa', 'bbb'])
        self.release.release(None, withdraw_one=True)
        self.assertEqual(self.fly.deployed, ['aaa', 'bbb'])

    def test_interrupted_withdrawal_repairs_private_replica_before_healthy_public_peer(self):
        for machine in self.fly.machines[:2]:
            machine['config']['services'] = [{'ports': [{'port': 443}]}]
        self.fly.failures['aaa'] = [{'exit_code': 0, 'stdout': 'jqplay-ready\n'}] + [
            {'exit_code': 1, 'stdout': ''}] * 12
        with self.assertRaisesRegex(RuntimeError, 'ready'):
            self.release.release(None, withdraw_one=True)
        self.assertEqual(self.fly.deployed, ['aaa'])
        self.assertFalse(self.fly.machines[0]['config']['services'])
        self.fly.failures['aaa'] = [{'exit_code': 1, 'stdout': ''}]
        self.release.release(None, withdraw_one=True)
        self.assertEqual(self.fly.deployed, ['aaa', 'aaa'])
        self.assertTrue(self.fly.machines[1]['config']['services'])

    def test_current_image_requires_matching_immutable_app_digest(self):
        for machine in self.fly.machines[:2]:
            machine['config']['services'] = [{'ports': [{'port': 443}]}]
        self.release.release(None, withdraw_one=True)
        for command in self.fly.events:
            if command[0] == 'deploy':
                self.assertEqual(command[command.index('--image') + 1], 'registry.fly.io/jqplay-next@sha256:' + 'a' * 64)
        self.fly.events.clear()
        for image in ['evil.example/image@sha256:' + 'a' * 64, 'registry.fly.io/jqplay-next:latest',
                      'registry.fly.io/jqplay-next@sha256:' + 'c' * 64]:
            registry, rest = image.split('/', 1)
            repository, _, digest = rest.partition('@')
            self.fly.machines[1]['image_ref'] = {'registry': registry, 'repository': repository, 'digest': digest}
            with self.assertRaises(RuntimeError):
                self.release.release(None, withdraw_one=True)
            self.assertEqual(self.fly.deployed, [])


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
