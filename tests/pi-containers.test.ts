import test from 'node:test';
import assert from 'node:assert/strict';
import { configSchema } from '../src/config.js';
import { Monitor } from '../src/monitor.js';
import { GitHubIssues } from '../src/github.js';
import { createServer } from '../src/server.js';
import { PI_IMAGE, parsePiContainers, scanPiContainers, splitImageReference } from '../src/pi-containers.js';
import type { CommandResult } from '../src/process.js';

const PI_ID = '8bd3aa6c267e1b615c18e7daf9cce9b4a234fde9511cd22db0fedb2aa775525e';
const ok = (output: string): CommandResult => ({ code: 0, output, timedOut: false, truncated: false });

const PS = JSON.stringify([
  { Id: 'aaaa', Names: ['pi-loop'], Image: 'localhost/pi:latest', ImageID: PI_ID, State: 'running', Created: 1794477035 },
  { Id: 'bbbb', Names: ['pi-old'], Image: 'localhost/pi:1.4.0', ImageID: 'cccc', State: 'running', Created: 1794390000 },
  { Id: 'dddd', Names: ['halogen-flash-server'], Image: 'ghcr.io/peonist-ai/halogen-flash-server:latest', ImageID: 'eeee', State: 'running', Created: 1794478000 },
  { Id: 'ffff', Names: ['pi-stopped'], Image: 'localhost/pi:1.5.2', ImageID: PI_ID, State: 'exited', Created: 1794477100 }
]);
// Podman 5.x leaves RepoTags null and reports the names under Names instead.
const IMAGES = JSON.stringify([
  { Id: PI_ID, RepoTags: null, Names: ['localhost/pi:latest', 'localhost/pi:1.5.2'] },
  { Id: 'cccc', RepoTags: ['localhost/pi:1.4.0'], Names: ['localhost/pi:1.4.0'] },
  { Id: 'eeee', RepoTags: ['ghcr.io/peonist-ai/halogen-flash-server:latest'], Names: ['ghcr.io/peonist-ai/halogen-flash-server:latest'] }
]);

test('image references split into repository and tag across registry and digest forms', () => {
  assert.deepEqual(splitImageReference('localhost/pi:1.5.2'), { repository: 'localhost/pi', tag: '1.5.2' });
  assert.deepEqual(splitImageReference('localhost/pi'), { repository: 'localhost/pi', tag: null });
  assert.deepEqual(splitImageReference('localhost:5000/pi:1.5.2'), { repository: 'localhost:5000/pi', tag: '1.5.2' });
  assert.deepEqual(splitImageReference('localhost/pi@sha256:03cf'), { repository: 'localhost/pi', tag: null });
});

test('only running localhost/pi containers are listed, newest first', () => {
  const containers = parsePiContainers(PS, IMAGES);
  assert.deepEqual(containers.map(c => c.name), ['pi-loop', 'pi-old']);
  assert.equal(containers[0].createdAt, new Date(1794477035 * 1000).toISOString());
  assert.ok(containers[0].createdAt! > containers[1].createdAt!);
});

test('a latest alias resolves to the version tag the image actually carries', () => {
  assert.equal(parsePiContainers(PS, IMAGES)[0].version, '1.5.2');
  // Without the image list the container's own reference is the only evidence available.
  assert.equal(parsePiContainers(PS, null)[0].version, 'latest');
  assert.equal(parsePiContainers(PS, null)[1].version, '1.4.0');
});

test('containers from other images and unreadable inventory are never reported as pi containers', () => {
  assert.equal(parsePiContainers(PS, IMAGES).some(c => c.name === 'halogen-flash-server'), false);
  assert.deepEqual(parsePiContainers('[]', '[]'), []);
  assert.throws(() => parsePiContainers('not json', '[]'), /podman ps returned unreadable JSON/);
  assert.throws(() => parsePiContainers('[]', '{'), /podman images returned unreadable JSON/);
  assert.throws(() => parsePiContainers('{"Names":"pi"}', '[]'), /podman ps returned an unexpected format/);
});

test('scan asks Podman for running containers and resolves tags from the image list', async () => {
  const calls: string[][] = [];
  const containers = await scanPiContainers(async (command, args) => {
    calls.push([command, ...args]);
    return ok(args[0] === 'ps' ? PS : IMAGES);
  });
  assert.deepEqual(calls, [
    ['podman', 'ps', '--filter', 'status=running', '--format', 'json'],
    ['podman', 'images', '--format', 'json']
  ]);
  assert.deepEqual(containers.map(c => `${c.name}:${c.version}`), ['pi-loop:1.5.2', 'pi-old:1.4.0']);
});

test('scan fails loudly on a broken container query but tolerates a missing image list', async () => {
  await assert.rejects(scanPiContainers(async () => ({ code: 125, output: 'podman: no such command', timedOut: false, truncated: false })),
    /no such command/);
  await assert.rejects(scanPiContainers(async () => ({ code: 0, output: '', timedOut: true, truncated: false })), /timed out/);
  const containers = await scanPiContainers(async (_command, args) =>
    args[0] === 'ps' ? ok(PS) : { code: 1, output: 'image store locked', timedOut: false, truncated: false });
  assert.deepEqual(containers.map(c => `${c.name}:${c.version}`), ['pi-loop:latest', 'pi-old:1.4.0']);
});

async function withServer(scanPi: () => Promise<ReturnType<typeof parsePiContainers>>) {
  const config = configSchema.parse({ scriptsDirectory: '/absent', monitoredPaths: [], resources: [{ id: 'ai', name: 'AI', containerName: 'ai' }] });
  const monitor = new Monitor(config, async () => ok('[]'));
  const github = new GitHubIssues(config.github, async () => ({ hasNext: false, data: [] }));
  const server = createServer(monitor, 'dist/public', undefined, async () => [], undefined, github, scanPi);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
}

test('the pi container endpoint reports running containers with name, version and created time', async () => {
  const { base, server } = await withServer(async () => parsePiContainers(PS, IMAGES));
  try {
    const response = await fetch(`${base}/api/pi-containers`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.image, PI_IMAGE);
    assert.deepEqual(data.error, null);
    assert.deepEqual(data.containers[0], { name: 'pi-loop', version: '1.5.2', image: 'localhost/pi:latest', createdAt: new Date(1794477035 * 1000).toISOString() });

    const status = await (await fetch(`${base}/api/status`)).json();
    assert.deepEqual(status.piContainers.image, PI_IMAGE);
    assert.deepEqual(status.piContainers.containers.map((c: { name: string }) => c.name), ['pi-loop', 'pi-old']);
    assert.equal(status.piContainers.error, null);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('an unavailable pi scan is reported instead of an empty list', async () => {
  const { base, server } = await withServer(async () => { throw new Error('Podman socket unavailable'); });
  try {
    const response = await fetch(`${base}/api/pi-containers`);
    assert.equal(response.status, 503);
    const data = await response.json();
    assert.equal(data.containers, null);
    assert.match(data.error, /Podman socket unavailable/);
    // The combined status endpoint still answers, with the failure confined to its own section.
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.piContainers.containers, null);
    assert.match(status.piContainers.error, /Podman socket unavailable/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
