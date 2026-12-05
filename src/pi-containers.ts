import { run, type Runner } from './process.js';

/** Locally built image whose running containers the Containers tab lists separately. */
export const PI_IMAGE = 'localhost/pi';

export type PiContainer = {
  /** Podman container name. */
  name: string;
  /** Image version tag, e.g. "1.5.2"; "latest" when the image carries no version tag. */
  version: string;
  /** Image reference the container reports, kept so the UI can show what a version was derived from. */
  image: string;
  /** Container creation time (ISO 8601), or null when Podman reported no usable timestamp. */
  createdAt: string | null;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];

/** "localhost:5000/pi:1.5.2" keeps its registry port; digest references lose the digest. */
export function splitImageReference(reference: string): { repository: string; tag: string | null } {
  const withoutDigest = reference.split('@')[0];
  const slash = withoutDigest.lastIndexOf('/');
  const colon = withoutDigest.lastIndexOf(':');
  return colon > slash
    ? { repository: withoutDigest.slice(0, colon), tag: withoutDigest.slice(colon + 1) }
    : { repository: withoutDigest, tag: null };
}

function parseArray(output: string, label: string): Array<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error(`${label} returned unreadable JSON`);
  }
  if (!Array.isArray(parsed) || !parsed.every(item => item !== null && typeof item === 'object' && !Array.isArray(item))) {
    throw new Error(`${label} returned an unexpected format`);
  }
  return parsed as Array<Record<string, unknown>>;
}

/**
 * Running containers built from `repository`, newest first.
 *
 * `imagesOutput` is `podman images --format json` output. Podman reports the image a container was
 * started from verbatim, so a container launched from the `latest` alias needs the local image list to
 * report the version tag that alias currently points at. Podman also spreads those names across
 * `RepoTags` and `Names` depending on version, so both are read.
 */
export function parsePiContainers(psOutput: string, imagesOutput: string | null, repository = PI_IMAGE): PiContainer[] {
  const tagsById = new Map<string, string[]>();
  for (const image of parseArray(imagesOutput ?? '[]', 'podman images')) {
    if (typeof image.Id !== 'string' || image.Id.length === 0) continue;
    const names = [...strings(image.RepoTags), ...strings(image.Names)];
    if (names.length) tagsById.set(image.Id, [...(tagsById.get(image.Id) ?? []), ...names]);
  }
  // Podman reports image ids at varying lengths, so match on the shared prefix.
  const namesFor = (imageId: string): string[] => {
    if (!imageId) return [];
    const exact = tagsById.get(imageId);
    if (exact) return exact;
    return [...tagsById.entries()].filter(([id]) => id.startsWith(imageId) || imageId.startsWith(id)).flatMap(([, names]) => names);
  };

  const containers: PiContainer[] = [];
  for (const item of parseArray(psOutput, 'podman ps')) {
    if (String(item.State ?? '').toLowerCase() !== 'running') continue;
    const image = typeof item.Image === 'string' ? item.Image : '';
    const imageId = typeof item.ImageID === 'string' ? item.ImageID : '';
    const names = typeof item.Names === 'string' ? [item.Names] : strings(item.Names);
    const references = [image, ...namesFor(imageId)].filter(reference => reference.length > 0);
    const parts = references.map(splitImageReference).filter(part => part.repository === repository);
    if (!parts.length) continue;
    // A `latest` alias is not a version; prefer any concrete tag for the same image.
    const versioned = parts.map(part => part.tag).filter(tag => tag !== null && tag !== 'latest');
    const seconds = typeof item.Created === 'number' && Number.isFinite(item.Created) ? item.Created : null;
    containers.push({
      name: names[0] ?? (imageId ? imageId.slice(0, 12) : '<unnamed>'),
      version: versioned[0] ?? parts[0].tag ?? 'unknown',
      image,
      createdAt: seconds === null ? null : new Date(seconds * 1000).toISOString()
    });
  }
  return containers.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.name.localeCompare(b.name));
}

export async function scanPiContainers(runner: Runner = run, repository = PI_IMAGE): Promise<PiContainer[]> {
  const running = await runner('podman', ['ps', '--filter', 'status=running', '--format', 'json'], 10000);
  if (running.timedOut) throw new Error('Podman container scan timed out');
  if (running.truncated) throw new Error('Podman container scan output was truncated');
  if (running.code !== 0) throw new Error(running.output.trim() || `Podman container scan exited with code ${running.code}`);
  // Tag resolution is a refinement: fall back to each container's own image reference if the image list is unavailable.
  const images = await runner('podman', ['images', '--format', 'json'], 10000);
  const imagesOutput = images.code === 0 && !images.timedOut && !images.truncated ? images.output : null;
  return parsePiContainers(running.output, imagesOutput, repository);
}
