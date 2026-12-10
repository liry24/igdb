import type { Endpoint } from './schema.js'
import type { RequestOptions } from './transport.js'

export type Scalar = string | number | boolean

export type PredicateAst =
    | {
          readonly kind: 'compare'
          readonly path: string
          readonly op: '=' | '!='
          readonly value: Scalar
      }
    | {
          readonly kind: 'compare'
          readonly path: string
          readonly op: '>' | '>=' | '<' | '<='
          readonly value: number
      }
    | {
          readonly kind: 'and' | 'or'
          readonly children: readonly PredicateAst[]
      }
    | {
          readonly kind: 'stringMatch'
          readonly path: string
          readonly mode: 'exact' | 'prefix' | 'postfix' | 'infix'
          readonly value: string
          readonly caseSensitive: boolean
      }
    | {
          readonly kind:
              | 'in'
              | 'notIn'
              | 'arrayContains'
              | 'arrayOverlaps'
              | 'arrayEquals'
              | 'arrayNotContains'
              | 'arrayNotOverlaps'
          readonly path: string
          readonly values: readonly Scalar[]
      }
    | {
          readonly kind: 'isNull' | 'isNotNull'
          readonly path: string
      }
    | {
          readonly kind: 'const'
          readonly value: boolean
      }

export interface OrderAst {
    readonly path: string
    readonly direction: 'asc' | 'desc'
}

export interface MultiQueryPlanEntry {
    readonly name: string
    readonly plan: QueryPlan
}

export interface QueryPlan {
    readonly mode?: 'query' | 'count' | 'multiquery' | undefined
    readonly endpoint: Endpoint
    readonly multiquery?: readonly MultiQueryPlanEntry[] | undefined
    readonly fields: readonly string[]
    readonly exclude?: readonly string[] | undefined
    readonly where?: PredicateAst | undefined
    readonly orderBy?: OrderAst | undefined
    readonly search?: string | undefined
    readonly limit?: number | undefined
    readonly offset?: number | undefined
}

export type EmulatorExecutor = (
    plan: QueryPlan,
    query: string,
    options: RequestOptions | undefined,
    signal: AbortSignal,
) => Promise<unknown>

declare const emulatorBrand: unique symbol

/** Opaque emulator adapter accepted by createIgdbClient({ emulator }). */
export interface IgdbEmulator {
    readonly [emulatorBrand]: true
}
