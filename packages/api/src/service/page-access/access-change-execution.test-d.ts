/**
 * The types that keep the execution context internal: only the module that proves a plan row and an operation belong
 * together can build one, so no request input can pose as it.
 */
import type { AccessChangeCommand } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { AccessChangePlanDocument } from 'src/models/access-change-plan';
import type { AuthorizationOperationDocument } from 'src/models/authorization-operation';
import { type AccessChangeExecutionContext, readAccessChangeExecutionContext, validateAccessChangeExecution } from './access-change-execution';
import type { AccessChangePrincipal, AccessChangeProposeRequest } from './access-change-plans';
import type { PlanContext } from './authorization-operations';

declare const crowi: Crowi;
declare const operation: AuthorizationOperationDocument;
declare const plan: AccessChangePlanDocument;
declare const planContext: PlanContext;
declare const approverId: Types.ObjectId;
declare const command: AccessChangeCommand;
declare const request: AccessChangeProposeRequest;
declare const principal: AccessChangePrincipal;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

// The only producer is the reader that checks the plan against the operation, and it may answer nothing.
export const read: Promise<AccessChangeExecutionContext | null> = readAccessChangeExecutionContext(crowi, operation);

// Case: a literal made of the same fields is not a context, because the brand is not nameable outside the module.
// @ts-expect-error the context carries a module-private brand
export const forged: AccessChangeExecutionContext = {
  plan,
  planContext,
  approverId,
  command,
  intent: { kind: 'role.delete', roleId: '' },
  acceptedAt: new Date(),
};

// Case: nothing a request supplies is a context either.
// @ts-expect-error a proposal request is not an execution context
export const fromRequest: AccessChangeExecutionContext = request;
// @ts-expect-error a principal is not an execution context
export const fromPrincipal: AccessChangeExecutionContext = principal;

// The validation takes the operation and reads its context itself; it cannot be handed a prebuilt one.
// @ts-expect-error validateAccessChangeExecution accepts an operation, not a context
export const handedContext = validateAccessChangeExecution(crowi, {} as AccessChangeExecutionContext);

export type ValidationInput = Expect<Equal<Parameters<typeof validateAccessChangeExecution>[1], AuthorizationOperationDocument>>;
