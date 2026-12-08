import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

interface BundleMeasurement {
    readonly name: string
    readonly raw: number
    readonly gzip: number
}

interface BundleReport {
    readonly version: 1
    readonly results: readonly BundleMeasurement[]
}

interface Entrypoint {
    readonly name: string
    readonly file: string
}

async function resolveEntrypoints(packageRoot: string): Promise<readonly Entrypoint[]> {
    const raw: unknown = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
    if (typeof raw !== 'object' || raw === null || !('name' in raw) || typeof raw.name !== 'string') {
        throw new Error(`Invalid package.json under ${packageRoot}`)
    }
    const pkgName = raw.name
    const exportsField = 'exports' in raw ? raw.exports : undefined
    if (typeof exportsField !== 'object' || exportsField === null) {
        return [{ name: pkgName, file: 'dist/index.js' }]
    }
    const entries: Entrypoint[] = []
    for (const [subpath, target] of Object.entries(exportsField)) {
        const defaultPath =
            typeof target === 'string'
                ? target
                : typeof target === 'object' &&
                    target !== null &&
                    'default' in target &&
                    typeof target.default === 'string'
                  ? target.default
                  : undefined
        if (!defaultPath) continue
        const name = subpath === '.' ? pkgName : `${pkgName}${subpath.slice(1)}`
        entries.push({ name, file: defaultPath.replace(/^\.\//, '') })
    }
    return entries
}

const cliArgs = process.argv.slice(2)

function option(flag: string): string | undefined {
    const index = cliArgs.indexOf(flag)
    if (index === -1) return undefined
    const value = cliArgs[index + 1]
    if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${flag}`)
    }
    return value
}

function required(value: string | undefined, label: string): string {
    if (!value) throw new Error(`Missing required argument: ${label}`)
    return value
}

async function emit(text: string, outputPath: string | undefined): Promise<void> {
    if (outputPath) {
        await writeFile(outputPath, text, 'utf8')
        return
    }
    process.stdout.write(text)
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    return `${(bytes / 1024).toFixed(2)} kB`
}

function formatDelta(delta: number): string {
    if (delta === 0) return '0 B'
    const sign = delta > 0 ? '+' : '-'
    return `${sign}${formatBytes(Math.abs(delta))}`
}

async function measure(packageRoot: string): Promise<BundleReport> {
    const entrypoints = await resolveEntrypoints(packageRoot)
    const results: BundleMeasurement[] = []
    for (const entry of entrypoints) {
        const filePath = join(packageRoot, entry.file)
        if (!existsSync(filePath)) continue
        // oxlint-disable-next-line no-await-in-loop -- Entrypoint list is small and read sequentially for deterministic order.
        const rawBuf = await readFile(filePath)
        const gzipBuf = gzipSync(rawBuf, { level: 9 })
        results.push({
            name: entry.name,
            raw: rawBuf.byteLength,
            gzip: gzipBuf.byteLength,
        })
    }
    if (results.length === 0) {
        throw new Error(`No built dist/*.js files found under ${packageRoot}. Run "upm run build" first.`)
    }
    return { version: 1, results }
}

async function readReport(filePath: string): Promise<BundleReport> {
    const raw: unknown = JSON.parse(await readFile(filePath, 'utf8'))
    if (typeof raw !== 'object' || raw === null || !('results' in raw) || !Array.isArray(raw.results)) {
        throw new Error(`Invalid bundle report: ${filePath}`)
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Structure validated above.
    return raw as BundleReport
}

function compare(base: BundleReport, head: BundleReport): string {
    const baseByName = new Map(base.results.map((item) => [item.name, item]))
    const headByName = new Map(head.results.map((item) => [item.name, item]))
    const names = [...new Set([...baseByName.keys(), ...headByName.keys()])]

    const lines = [
        '### Bundle Size',
        '',
        '| Entrypoint | Raw | Δ Raw | Gzip | Δ Gzip |',
        '| --- | ---: | ---: | ---: | ---: |',
    ]

    let baseRawTotal = 0
    let headRawTotal = 0
    let baseGzipTotal = 0
    let headGzipTotal = 0

    for (const name of names) {
        const b = baseByName.get(name)
        const h = headByName.get(name)
        baseRawTotal += b?.raw ?? 0
        headRawTotal += h?.raw ?? 0
        baseGzipTotal += b?.gzip ?? 0
        headGzipTotal += h?.gzip ?? 0

        if (!b && h) {
            lines.push(`| \`${name}\` | ${formatBytes(h.raw)} | new | ${formatBytes(h.gzip)} | new |`)
        } else if (b && !h) {
            lines.push(`| \`${name}\` | removed | ${formatDelta(-b.raw)} | removed | ${formatDelta(-b.gzip)} |`)
        } else if (b && h) {
            lines.push(
                `| \`${name}\` | ${formatBytes(h.raw)} | ${formatDelta(h.raw - b.raw)} | ${formatBytes(h.gzip)} | ${formatDelta(h.gzip - b.gzip)} |`,
            )
        }
    }

    lines.push(
        `| **Total** | **${formatBytes(headRawTotal)}** | **${formatDelta(headRawTotal - baseRawTotal)}** | **${formatBytes(headGzipTotal)}** | **${formatDelta(headGzipTotal - baseGzipTotal)}** |`,
    )
    lines.push('')
    return lines.join('\n')
}

const output = option('--output')

if (cliArgs[0] === '--compare') {
    const base = await readReport(required(cliArgs[1], 'base report'))
    const head = await readReport(required(cliArgs[2], 'head report'))
    await emit(compare(base, head), output)
} else {
    const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const packageRoot = resolve(option('--package-root') ?? defaultRoot)
    await emit(`${JSON.stringify(await measure(packageRoot), null, 2)}\n`, output)
}
