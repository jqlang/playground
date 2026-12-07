#!/usr/bin/env python3
"""Resolve pushed RepoDigests on stdin to the runnable Linux/amd64 Fly image."""
import json
import re
import subprocess
import sys

REPOSITORY = 'registry.fly.io/jqplay-next'
DIGEST = r'sha256:[a-f0-9]{64}'
INDEX_TYPES = {'application/vnd.oci.image.index.v1+json',
               'application/vnd.docker.distribution.manifest.list.v2+json'}
MANIFEST_TYPES = {'application/vnd.oci.image.manifest.v1+json',
                  'application/vnd.docker.distribution.manifest.v2+json'}
CONFIG_TYPES = {'application/vnd.oci.image.config.v1+json',
                'application/vnd.docker.container.image.v1+json'}


def inspect(image, config=False):
    # Buildx uses the same Docker credentials established by flyctl auth docker.
    # Every registry lookup uses an immutable reference, never the release tag.
    options = ['--format', '{{json .Image}}'] if config else ['--raw']
    result = subprocess.run(['docker', 'buildx', 'imagetools', 'inspect', *options, image],
                            check=True, capture_output=True, text=True, timeout=60)
    return json.loads(result.stdout)


def linux_amd64(platform):
    return (platform.get('os') == 'linux' and platform.get('architecture') == 'amd64'
            and platform.get('variant', '') in ('', 'v1'))


def resolve(refs):
    if (not isinstance(refs, list) or len(refs) != 1 or not isinstance(refs[0], str)
            or not re.fullmatch(re.escape(REPOSITORY) + '@' + DIGEST, refs[0])):
        raise ValueError('Expected one immutable pushed app registry reference')
    image = refs[0]
    manifest = inspect(image)
    if manifest.get('schemaVersion') != 2:
        raise ValueError('Expected a version 2 image manifest or index')
    if manifest.get('mediaType') in INDEX_TYPES:
        candidates = [item for item in manifest['manifests']
                      if item.get('mediaType') in MANIFEST_TYPES
                      and linux_amd64(item.get('platform', {}))
                      and item.get('annotations', {}).get('vnd.docker.reference.type') != 'attestation-manifest']
        if len(candidates) != 1 or not re.fullmatch(DIGEST, candidates[0].get('digest', '')):
            raise ValueError('Expected exactly one runnable Linux/amd64 manifest')
        image = REPOSITORY + '@' + candidates[0]['digest']
        manifest = inspect(image)
    if (manifest.get('schemaVersion') != 2 or manifest.get('mediaType') not in MANIFEST_TYPES
            or manifest.get('config', {}).get('mediaType') not in CONFIG_TYPES
            or not re.fullmatch(DIGEST, manifest.get('config', {}).get('digest', ''))
            or not isinstance(manifest.get('layers'), list)):
        raise ValueError('Expected a runnable image manifest')
    if not linux_amd64(inspect(image, config=True)):
        raise ValueError('Image configuration must be Linux/amd64')
    return image


def main():
    try:
        image = resolve(json.load(sys.stdin))
    except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError):
        # Registry errors may contain authentication details; do not echo them.
        sys.exit('Could not resolve exactly one runnable Linux/amd64 app image')
    print('image=' + image)


if __name__ == '__main__':
    main()
