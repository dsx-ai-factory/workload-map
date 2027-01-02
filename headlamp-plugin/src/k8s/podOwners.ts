// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { Owner, Pod } from '../lib/karta/karta.types';
import { discoveryPath } from './clusterRequest';

// Reads one API path and returns its parsed body.
export type RequestFn = (path: string) => Promise<unknown>;

// Where the time of a read went, in milliseconds, and how many requests it made.
export interface ReadTimings {
  podsMs: number;
  ownersMs: number;
  requests: number;
}

interface PodsAndOwners {
  pods: Pod[];
  // The objects between the workload and its pods.
  owners: Owner[];
  // Reads that failed, so the page can say the pod list may be incomplete.
  warnings: string[];
  timings: ReadTimings;
}

// What discovery says about the kinds of one group version: the plural to read
// them by, whether they live in a namespace, and the verbs the cluster allows.
type KindResources = Map<string, { plural: string; namespaced: boolean; verbs: string[] }>;

// Kept by the caller across calls, keyed by apiVersion, since the plurals of a
// cluster do not change from one poll to the next.
export type ResourceCache = Map<string, CacheEntry>;

// retryAt is set once the group version did not list a kind that was asked for.
interface CacheEntry {
  kinds: Promise<KindResources>;
  retryAt?: number;
}

interface ObjectList<T> {
  items?: T[];
  metadata?: { continue?: string };
}

interface ResourceList {
  resources?: { name: string; kind: string; namespaced?: boolean; verbs?: string[] }[];
}

// The walk up the owners stops here, as the attribution does.
const MAX_DEPTH = 10;

// Objects per request. A namespace can hold thousands of pods and of old
// ReplicaSets, so one request for all of them is too large to wait for.
const PAGE_SIZE = 500;

// What one list may cost: a server that never stops returning a continue token
// must not keep the read, and the polls behind it, open for ever.
const MAX_PAGES = 100;
const LIST_DEADLINE_MS = 60_000;
// A kind that discovery does not list is asked for again after this long, so a
// CRD installed later is found without asking on every poll.
const NOT_SERVED_RETRY_MS = 60_000;

// Up to this many owners of one kind are read by name, which asks for the
// objects the pods name and nothing else. Past it one list is cheaper than
// that many requests. A namespace also holds the owners of other workloads, and
// the old ones can number in the thousands.
const OWNER_GET_LIMIT = 20;

// group/version or version, as the API server accepts them. The value comes
// from an ownerReference, which whoever can create a pod controls, and it ends
// up in a request path, so anything else is refused before it is used.
const API_VERSION = /^([a-z0-9]([a-z0-9.-]*[a-z0-9])?\/)?[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;

async function listAll<T>(request: RequestFn, path: string): Promise<T[]> {
  const items: T[] = [];
  const started = Date.now();
  const tokens = new Set<string>();
  let next = '';
  let pages = 0;
  do {
    if (++pages > MAX_PAGES) {
      throw new Error(`the list of ${path} has more than ${MAX_PAGES} pages`);
    }
    if (Date.now() - started > LIST_DEADLINE_MS) {
      throw new Error(`the list of ${path} took longer than ${LIST_DEADLINE_MS / 1000}s`);
    }
    const query = `limit=${PAGE_SIZE}${next ? `&continue=${encodeURIComponent(next)}` : ''}`;
    const page = (await request(`${path}?${query}`)) as ObjectList<T>;
    items.push(...(page.items ?? []));
    next = page.metadata?.continue ?? '';
    if (next && tokens.has(next)) {
      throw new Error(`the list of ${path} returned the same continue token twice`);
    }
    tokens.add(next);
  } while (next);
  return items;
}

// Lists the pods of a namespace, then reads the objects that own them, level by
// level, until a level adds nothing: each owner by name when a kind has few of
// them, and one list of the kind otherwise. The workload itself is not read:
// attribution stops at its uid. The plural of a kind comes from discovery, since
// it cannot be derived from the name, and is asked once per group version.
export async function loadPodsAndOwners(
  request: RequestFn,
  namespace: string,
  workloadUid: string | undefined,
  resources: ResourceCache = new Map()
): Promise<PodsAndOwners> {
  const started = performance.now();
  let requests = 0;
  const send: RequestFn = path => {
    requests++;
    return request(path);
  };
  const warnings: string[] = [];
  const encodedNamespace = encodeURIComponent(namespace);
  const pods = await listAll<Pod>(send, `/api/v1/namespaces/${encodedNamespace}/pods`);

  const podsMs = Math.round(performance.now() - started);

  const known = new Set<string>(pods.flatMap(pod => (pod.metadata.uid ? [pod.metadata.uid] : [])));
  const owners: Owner[] = [];
  const resourcesOf = (apiVersion: string) => {
    let entry = resources.get(apiVersion);
    if (entry?.retryAt !== undefined && Date.now() >= entry.retryAt) {
      entry = undefined;
    }
    if (!entry) {
      const created: CacheEntry = {
        kinds: (send(discoveryPath(apiVersion)) as Promise<ResourceList>).then(
          list =>
            new Map(
              (list.resources ?? [])
                // Subresources such as replicasets/status carry the kind of their
                // parent and are listed after it, so they would replace the plural.
                .filter(resource => !resource.name.includes('/'))
                .map(resource => [
                  resource.kind,
                  {
                    plural: resource.name,
                    namespaced: resource.namespaced !== false,
                    verbs: resource.verbs ?? [],
                  },
                ])
            )
        ),
      };
      // A failed discovery is asked again on the next call. Only its own entry
      // goes: a later read may have put a healthy one in its place.
      created.kinds.catch(() => {
        if (resources.get(apiVersion) === created) {
          resources.delete(apiVersion);
        }
      });
      resources.set(apiVersion, created);
      entry = created;
    }
    return entry;
  };

  let level: { metadata: { ownerReferences?: Owner['metadata']['ownerReferences'] } }[] = pods;
  for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth++) {
    const wanted = new Map<string, { apiVersion: string; kind: string; name?: string }>();
    for (const object of level) {
      for (const reference of object.metadata.ownerReferences ?? []) {
        const { uid, apiVersion, kind, name } = reference;
        if (
          reference.controller &&
          uid &&
          apiVersion &&
          kind &&
          uid !== workloadUid &&
          !known.has(uid) &&
          // The core group has no workload kind but the replication controller.
          // Whoever can create a pod names the owner, so a Secret or a Node named
          // here would be read with the rights of the viewer, and the kubelet
          // owns its mirror pods through their Node.
          (apiVersion !== 'v1' || kind === 'ReplicationController')
        ) {
          wanted.set(uid, { apiVersion, kind, name });
        }
      }
    }
    // How many objects of this level each kind owns, so a warning says how much
    // could not be matched: the kind may own nothing of this workload, and this
    // cannot be told until it is read.
    const kinds = new Map<
      string,
      { apiVersion: string; kind: string; names: (string | undefined)[] }
    >();
    for (const { apiVersion, kind, name } of wanted.values()) {
      const key = `${apiVersion}/${kind}`;
      const entry = kinds.get(key) ?? { apiVersion, kind, names: [] };
      entry.names.push(name);
      kinds.set(key, entry);
    }

    const next: Owner[] = [];
    await Promise.all(
      [...kinds.values()].map(async ({ apiVersion, kind, names }) => {
        const owned = names.length;
        if (!API_VERSION.test(apiVersion)) {
          warnings.push(`${kind} has an invalid apiVersion, so its pods may be missing`);
          return;
        }
        try {
          const discovered = resourcesOf(apiVersion);
          const resource = (await discovered.kinds).get(kind);
          if (!resource) {
            discovered.retryAt = Date.now() + NOT_SERVED_RETRY_MS;
            warnings.push(`${kind} is not served, so its pods may be missing`);
            return;
          }
          const byName =
            owned <= OWNER_GET_LIMIT &&
            resource.verbs.includes('get') &&
            names.every(name => name !== undefined && name !== '');
          if (!byName && !resource.verbs.includes('list')) {
            warnings.push(`${kind} cannot be read or listed, so its pods may be missing`);
            return;
          }
          const plural = encodeURIComponent(resource.plural);
          const base = discoveryPath(apiVersion);
          const collection = resource.namespaced
            ? `${base}/namespaces/${encodedNamespace}/${plural}`
            : `${base}/${plural}`;
          const items = byName
            ? (
                await Promise.all(
                  names.map(async name => {
                    try {
                      return (await send(
                        `${collection}/${encodeURIComponent(name as string)}`
                      )) as Owner;
                    } catch (failure) {
                      // An owner that is gone leaves its pods without a parent.
                      if ((failure as { status?: number }).status === 404) {
                        return undefined;
                      }
                      throw failure;
                    }
                  })
                )
              ).filter((item): item is Owner => item !== undefined)
            : await listAll<Owner>(send, collection);
          for (const item of items) {
            const uid = item.metadata.uid;
            if (uid !== undefined && !known.has(uid)) {
              known.add(uid);
              next.push(item);
            }
          }
        } catch (failure) {
          const reason = failure instanceof Error ? failure.message : String(failure);
          warnings.push(
            `${kind} could not be read, so the pods of its ${owned} owner(s) may be missing: ${reason}`
          );
        }
      })
    );
    owners.push(...next);
    level = next;
  }
  const ownersMs = Math.round(performance.now() - started) - podsMs;
  return { pods, owners, warnings, timings: { podsMs, ownersMs, requests } };
}
