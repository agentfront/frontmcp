import {
  FrontMcp,
  frontMcpMetadataSchema,
  type FrontMcpConfigInput,
  type FrontMcpConfigType,
  type FrontMcpMetadata,
  type FrontMcpMetadataInput,
  type HttpRouteConfig,
  type NextFn,
  type ServerRequest,
  type ServerResponse,
} from '../../../../index';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// The config a user writes may set one pagination field: the others take their defaults when it is parsed.
const pagination = { tools: { mode: 'auto' as const } };
export const decoratorInput: FrontMcpMetadataInput = {
  info: { name: 'paged', version: '1.0.0' },
  apps: [],
  pagination,
};
export const factoryInput: FrontMcpConfigInput = { info: { name: 'paged', version: '1.0.0' }, apps: [], pagination };

@FrontMcp({ info: { name: 'paged', version: '1.0.0' }, apps: [], pagination: { tools: { mode: 'auto' } } })
export class PagedServer {}

// What the server reads keeps every field: the parsed config and the metadata type alike.
type ParsedPageSize = NonNullable<NonNullable<FrontMcpConfigType['pagination']>['tools']>['pageSize'];
type MetadataPageSize = NonNullable<NonNullable<FrontMcpMetadata['pagination']>['tools']>['pageSize'];
export const parsedIsNumber: Equals<ParsedPageSize, number> = true;
export const metadataIsNumber: Equals<MetadataPageSize, number> = true;

const parsed: FrontMcpConfigType = frontMcpMetadataSchema.parse(decoratorInput);
export const pageSize: number | undefined = parsed.pagination?.tools?.pageSize;

// A route's handler is still called with a plain ServerRequest, as 1.15.1 allows.
declare const route: Extract<HttpRouteConfig, { handler: unknown }>;
declare const req: ServerRequest;
declare const res: ServerResponse;
declare const next: NextFn;
export const ran = route.handler(req, res, next);
