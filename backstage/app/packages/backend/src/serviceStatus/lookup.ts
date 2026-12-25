import {
  ANNOTATION_ORIGIN_LOCATION,
  Entity,
  parseEntityRef,
  stringifyEntityRef,
} from '@backstage/catalog-model';
import {
  NotAllowedError,
  NotFoundError,
  ServiceUnavailableError,
} from '@backstage/errors';
import { Reply } from './clients';
import { CostEstimate, estimate, Priced } from './cost';
import { scorecard } from './scorecard';
import { readStatus } from './status';
import { ScorecardItem, ServiceStatus } from './types';

const CLAIM = 'platform.jordandesigns.io/claim';
const SIZE = 'platform.jordandesigns.io/size';
const CLOUD = 'platform.jordandesigns.io/cloud';
const LABEL = '[a-z](?:[a-z0-9-]{0,28}[a-z0-9])?';
const CLAIM_PATH = new RegExp(
  `^claims/(${LABEL})/(${LABEL})\\.webservice\\.yaml$`,
);

export type Deps = {
  /** The only catalog file whose people and services are believed. */
  origin: string;
  entity: (ref: string) => Promise<Entity | undefined>;
  token: (team: string) => Promise<string>;
  status: (team: string, name: string, token: string) => Promise<Reply>;
  log: (message: string) => void;
};

export type Answer = {
  status: ServiceStatus;
  scorecard: ScorecardItem[];
  cost: CostEstimate;
};

/**
 * Answers for one catalog service. The request names the service and nothing
 * else. The team is the service's owner in the catalog, and the signed-in person
 * must be a member of it there, now and not only at sign-in.
 *
 * Anyone signed in can register more catalog files, so an entity from any other
 * origin counts as missing. Backstage sets that annotation itself. Membership is read
 * from the User's own spec, because a relation can come from another entity.
 */
export async function lookup(
  deps: Deps,
  userRef: string,
  component: string,
): Promise<Answer> {
  const missing = new NotFoundError('There is no such service in your teams.');
  if (!/^[a-z0-9-]{1,63}$/.test(component)) throw missing;
  const trusted = async (ref: string) => {
    const found = await deps.entity(ref);
    return found?.metadata.annotations?.[ANNOTATION_ORIGIN_LOCATION] ===
      deps.origin
      ? found
      : undefined;
  };

  const [person, service] = await Promise.all([
    trusted(userRef),
    trusted(`component:default/${component}`),
  ]);
  if (person?.kind !== 'User') {
    throw new NotAllowedError('You are not in the platform catalog.');
  }
  const [, team, name] =
    CLAIM_PATH.exec(service?.metadata.annotations?.[CLAIM] ?? '') ?? [];
  const memberOf = person.spec?.memberOf;
  // One answer for all of these, so nobody learns which services other teams have.
  if (
    !service ||
    !team ||
    service.spec?.owner !== `group:default/${team}` ||
    service.metadata.name !== `${team}-${name}` ||
    !Array.isArray(memberOf) ||
    !memberOf.some(m => m === team || m === `group:default/${team}`)
  ) {
    throw missing;
  }

  const unavailable = new ServiceUnavailableError(
    'The status is not available right now, so the state is unknown.',
  );
  let reply: Reply;
  try {
    reply = await deps.status(team, name, await deps.token(team));
  } catch (e) {
    deps.log(
      `status of ${team}/${name} could not be read: ${
        e instanceof Error ? e.message : 'unknown'
      }`,
    );
    throw unavailable;
  }
  if (reply.code === 404) {
    throw new NotFoundError(
      'The cluster has no such service yet, or not any more.',
    );
  }
  if (reply.code !== 200) {
    deps.log(`the status API answered ${reply.code} for ${team}/${name}`);
    throw unavailable;
  }
  let status: ServiceStatus;
  try {
    status = readStatus(JSON.parse(reply.body), team, name);
  } catch {
    deps.log(
      `the status API's answer for ${team}/${name} does not match its contract`,
    );
    throw unavailable;
  }
  const owner = await trusted(`group:default/${team}`);
  // Sizes come from the catalog, which holds what git asks for.
  const parts: Priced[] = [
    { kind: 'webservice', name, size: service.metadata.annotations?.[SIZE] },
  ];
  const prefix = `resource:default/${team}-`;
  for (const ref of resources(service)) {
    if (!ref?.startsWith(prefix)) {
      parts.push({ kind: 'other' });
      continue;
    }
    const database = ref.slice(prefix.length);
    const found = await trusted(ref);
    const facts = found?.metadata.annotations;
    const usable =
      found?.spec?.owner === `group:default/${team}` &&
      facts?.[CLAIM] === `claims/${team}/${database}.yaml` &&
      facts[CLOUD] === status.cloud;
    parts.push({
      kind: 'database',
      name: database,
      size: usable ? facts?.[SIZE] : undefined,
    });
  }
  // The claim in the cluster has a database. One that the catalog entry leaves
  // out must not make the total look complete.
  if (status.signals.database && !parts.some(p => p.kind === 'database')) {
    parts.push({ kind: 'other' });
  }
  return {
    status,
    scorecard: scorecard(service, status, owner?.kind === 'Group'),
    cost: estimate(status.cloud, parts),
  };
}

/** Each resource the service depends on, once. Undefined for one nobody can read. */
function resources(service: Entity): Set<string | undefined> {
  const dependsOn = service.spec?.dependsOn;
  const refs = new Set<string | undefined>();
  for (const raw of Array.isArray(dependsOn) ? dependsOn : []) {
    try {
      const ref = parseEntityRef(raw as string, {
        defaultNamespace: 'default',
      });
      if (ref.kind.toLowerCase() === 'resource') {
        refs.add(stringifyEntityRef(ref));
      }
    } catch {
      refs.add(undefined);
    }
  }
  return refs;
}
