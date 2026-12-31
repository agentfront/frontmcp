import { type MachineClientRef } from '@frontmcp/auth';
import { type Type } from '@frontmcp/di';

import { type ParsedPackageSpecifier } from '../../esm-loader/package-specifier';
import {
  type EsmOptions,
  type RemoteAuthConfig,
  type RemoteTransportOptions,
  type WorkflowMetadata,
} from '../metadata';

export enum WorkflowKind {
  CLASS_TOKEN = 'CLASS_TOKEN',
  VALUE = 'VALUE',
  DYNAMIC = 'DYNAMIC',
  ESM = 'ESM',
  REMOTE = 'REMOTE',
}

export type WorkflowClassTokenRecord = {
  kind: WorkflowKind.CLASS_TOKEN;
  provide: Type<any>;
  metadata: WorkflowMetadata;
};

export type WorkflowValueRecord = {
  kind: WorkflowKind.VALUE;
  provide: symbol;
  metadata: WorkflowMetadata;
};

export type WorkflowDynamicRecord = {
  kind: WorkflowKind.DYNAMIC;
  provide: string;
  metadata: WorkflowMetadata;
  registeredBy?: string;
  registeredAt: number;
  /** Subject of the caller who registered it; only that caller changes or removes it. */
  ownerSub?: string;
  /** Issuer of that caller's token. */
  ownerIss?: string;
  /** Tenant of that caller (`auth.tenant`); none without one. */
  ownerTenant?: string;
  /**
   * The Workload Identity Provider entry of a registrant that is a WAG principal: it does not run while that entry is
   * disabled, pending or removed.
   * @experimental
   */
  ownerWorkload?: { entry: string; issuer: string };
  /** The client of a registrant that acts for itself: it does not run once the client changed or is gone. */
  ownerClient?: MachineClientRef;
  /** Session of an anonymous caller who registered it. */
  ownerSessionId?: string;
};

export type WorkflowEsmRecord = {
  kind: WorkflowKind.ESM;
  provide: string;
  specifier: ParsedPackageSpecifier;
  metadata: WorkflowMetadata;
};

/** Single named workflow loaded from an npm package at runtime */
export type WorkflowEsmTargetRecord = {
  kind: WorkflowKind.ESM;
  provide: symbol;
  specifier: ParsedPackageSpecifier;
  /** Which workflow to load from the package */
  targetName: string;
  options?: EsmOptions;
  metadata: WorkflowMetadata;
};

/** Single named workflow proxied from a remote MCP server */
export type WorkflowRemoteRecord = {
  kind: WorkflowKind.REMOTE;
  provide: symbol;
  /** Remote MCP server URL */
  url: string;
  /** Which workflow to proxy */
  targetName: string;
  transportOptions?: RemoteTransportOptions;
  remoteAuth?: RemoteAuthConfig;
  metadata: WorkflowMetadata;
};

export type WorkflowRecord =
  | WorkflowClassTokenRecord
  | WorkflowValueRecord
  | WorkflowDynamicRecord
  | WorkflowEsmRecord
  | WorkflowEsmTargetRecord
  | WorkflowRemoteRecord;
