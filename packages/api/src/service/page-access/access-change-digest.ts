import { createHmac } from 'node:crypto';
import type { AccessChangeImpactCounts } from '@crowi/api-contract';
import { canonicalJson } from 'src/models/authorization-model-support';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';

/** The keyed hashes of permission-change plans. A plain hash of a guessed value never matches what is stored. */

/** The digest key is derived from the server's signing secret. */
const digestKey = (): Buffer => createHmac('sha256', resolveSignedTokenSecret()).update('crowi-access-change-digest-v1').digest();

export const hmacHex = (text: string): string => createHmac('sha256', digestKey()).update(text).digest('hex');

/** The counts of people only: the number of Pages under a target may change between an approval and its execution. */
export const peopleKeyOf = ({ usersLosingRead, usersGainingRead, usersLosingManage }: AccessChangeImpactCounts): string =>
  hmacHex(canonicalJson({ usersLosingRead, usersGainingRead, usersLosingManage }));
