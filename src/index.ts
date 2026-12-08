export { createIgdbClient, type IgdbClient } from './client.js'
export type { IgdbEmulator } from './emulator-bridge.js'
export { IgdbError, type IgdbErrorCode, type IgdbErrorPhase } from './errors.js'
export {
    and,
    arrayContains,
    arrayEquals,
    arrayNotContains,
    arrayNotOverlaps,
    arrayOverlaps,
    asc,
    contains,
    desc,
    endsWith,
    eq,
    gt,
    gte,
    ieq,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    ne,
    notInArray,
    or,
    startsWith,
    type FieldRef,
    type OrderExpr,
    type Predicate,
    type StringMatchOptions,
} from './expressions.js'
export type { IgdbQuery, PaginateOptions } from './query.js'
export type * from './schema.js'
export {
    createMemoryTokenCache,
    getIgdbAccessToken,
    type GetIgdbAccessTokenOptions,
    type IgdbClientOptions,
    type IgdbRateLimitOptions,
    type IgdbRetryContext,
    type IgdbToken,
    type IgdbTokenCache,
    type RequestOptions,
} from './transport.js'
export type { EndpointFields, QueryResult, ValidateExcludeFields, ValidateFields } from './types.js'
export type {
    IgdbCountSubQuery,
    IgdbMultiQuery,
    IgdbSubQuery,
    MultiqueryBuilder,
    MultiQueryEntry,
    MultiQueryResult,
} from './multiquery.js'
export type { IgdbWebhook, IgdbWebhookMethod, IgdbWebhooksClient, RegisterWebhookOptions } from './webhooks-client.js'
export type { IgdbDataDumpDetail, IgdbDataDumpSummary, IgdbDumpsClient } from './dumps.js'
