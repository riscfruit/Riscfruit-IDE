import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const COMPILE_FQBNS = [
    'rp2040:rp2040:generic_rp2350:arch=riscv,flash=2097152_0',
    'rp2040:rp2040:generic_rp2350:arch=arm,flash=2097152_0',
]

const DEFAULT_FQBN = COMPILE_FQBNS[0]
const MAX_BODY_BYTES = 1024 * 1024
const MAX_FLASH_BODY_BYTES = 8 * 1024 * 1024
const MAX_FILES = 20
const MAX_FILE_BYTES = 512 * 1024
const MAX_LOG_CHARS = 64 * 1024
const SKETCH_EXTS = ['.ino', '.cpp', '.cc', '.cxx', '.c', '.h', '.hpp']
const BASENAME_RE = /^[A-Za-z0-9_.-]+$/

function sendJson(res, status, body, extraHeaders = {}) {
    const data = JSON.stringify(body)
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(data),
        'Cache-Control': 'no-cache',
        ...extraHeaders,
    })
    res.end(data)
}

function hostnameOf(value, fallback) {
    try {
        // URL.hostname keeps the brackets on IPv6 literals ("[::1]")
        return new URL(value).hostname.replace(/^\[(.*)\]$/, '$1')
    } catch {
        return fallback
    }
}

// Structural UF2 check: whole 512-byte blocks, UF2 start/end magics in
// every block. Used for cache entries and flash payloads so a truncated
// or corrupt image is never served or written to a board.
export function validateUf2Buffer(buf) {
    if (!buf || buf.length < 512 || buf.length % 512 !== 0) return false
    for (let off = 0; off < buf.length; off += 512) {
        if (buf.readUInt32LE(off) !== 0x0a324655) return false
        if (buf.readUInt32LE(off + 4) !== 0x9e5d5157) return false
        if (buf.readUInt32LE(off + 508) !== 0x0ab16f30) return false
    }
    return true
}

function isLocalRequest(req) {
    const host = req.headers.host
    if (host) {
        const name = hostnameOf(`http://${host}`, '')
        if (!['localhost', '127.0.0.1', '::1'].includes(name)) return false
    }
    const origin = req.headers.origin
    if (origin) {
        const name = hostnameOf(origin, '')
        if (!['localhost', '127.0.0.1', '::1'].includes(name)) return false
    }
    return true
}

// Returns {fqbn, files: [{name, source}]} or throws {status, error, log}.
export function validateCompileRequest(body) {
    const invalid = (log) => {
        throw { status: 400, error: 'invalid_request', log }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        invalid('request body must be a JSON object')
    }
    for (const key of Object.keys(body)) {
        if (key !== 'fqbn' && key !== 'files') invalid(`unexpected field: ${key}`)
    }

    let fqbn = DEFAULT_FQBN
    if (body.fqbn !== undefined) {
        if (typeof body.fqbn !== 'string' || !COMPILE_FQBNS.includes(body.fqbn)) {
            invalid(`unsupported fqbn: ${body.fqbn}`)
        }
        fqbn = body.fqbn
    }

    const files = body.files
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
        invalid('files must be an object mapping basenames to source text')
    }
    const names = Object.keys(files)
    if (names.length < 1 || names.length > MAX_FILES) {
        invalid(`files must contain between 1 and ${MAX_FILES} entries`)
    }

    const parsed = []
    let inoCount = 0
    for (const name of names) {
        if (!BASENAME_RE.test(name) || name === '.' || name === '..') {
            invalid(`invalid file name: ${name}`)
        }
        const ext = path.extname(name).toLowerCase()
        if (!SKETCH_EXTS.includes(ext)) invalid(`unsupported file type: ${name}`)
        if (ext === '.ino') inoCount++
        const source = files[name]
        if (typeof source !== 'string') invalid(`file ${name} must be a string`)
        if (Buffer.byteLength(source) > MAX_FILE_BYTES) {
            throw { status: 413, error: 'too_large', log: `file too large: ${name}` }
        }
        parsed.push({ name, source })
    }
    if (inoCount !== 1) invalid('exactly one .ino file is required')

    return { fqbn, files: parsed }
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let total = 0
        const idleTimer = setTimeout(() => req.destroy(), 30000)
        req.on('data', (chunk) => {
            total += chunk.length
            if (total > maxBytes) {
                chunks.length = 0
                reject({ status: 413, error: 'too_large', log: 'request body too large' })
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => {
            clearTimeout(idleTimer)
            resolve(Buffer.concat(chunks).toString('utf8'))
        })
        req.on('error', (err) => {
            clearTimeout(idleTimer)
            reject(err)
        })
    })
}

// Finds a mounted RP2350 BOOTSEL drive by looking for its INFO_UF2.TXT.
// Default roots cover Linux removable-media mount points (/run/media/<user>
// and /media/<user> are two levels deep, /mnt is one).
export async function findBootloaderDrive(roots) {
    const candidates = []
    for (const root of roots) {
        let entries
        try {
            entries = await fs.promises.readdir(root, { withFileTypes: true })
        } catch {
            continue
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue
            const first = path.join(root, entry.name)
            candidates.push(first)
            let subEntries
            try {
                subEntries = await fs.promises.readdir(first, { withFileTypes: true })
            } catch {
                continue
            }
            for (const sub of subEntries) {
                if (sub.isDirectory()) candidates.push(path.join(first, sub.name))
            }
        }
    }
    for (const dir of candidates) {
        try {
            const info = await fs.promises.readFile(path.join(dir, 'INFO_UF2.TXT'), 'utf8')
            if (/RP2350/i.test(info)) return dir
        } catch {}
    }
    return null
}

export class CompileBridge {
    constructor(options = {}) {
        this.bin = options.bin
            || process.env.VIPERIDE_COMPILE_BIN
            || 'arduino-cli'
        this.libraries = options.libraries
            || process.env.VIPERIDE_COMPILE_LIBRARIES
            || null
        const timeout = options.timeoutMs
            || Number(process.env.VIPERIDE_COMPILE_TIMEOUT_MS)
        this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 300000
        this.cacheDir = options.cacheDir
            || path.join(os.tmpdir(), 'riscfruit-compile-cache')
        this.driveRoots = options.driveRoots
            || ['/run/media', '/media', '/mnt']
        this.autoMount = options.autoMount !== false
        this.busy = false
        this.flashBusy = false
        this.child = null
    }

    async _statFingerprint(filePath) {
        try {
            const st = await fs.promises.stat(filePath)
            return `${filePath}:${st.size}:${st.mtimeMs}`
        } catch {
            return `${filePath}:missing`
        }
    }

    // Fingerprint of the toolchain inputs that affect the output bytes:
    // the compiler binary itself, every file under an optional libraries
    // dir (path/size/mtime), and the installed rp2040 core directory.
    // Editing a library or updating the core therefore misses the cache
    // instead of silently returning stale firmware.
    async _toolchainFingerprint() {
        const parts = []
        let binPath = this.bin
        if (!binPath.includes('/')) {
            for (const dir of (process.env.PATH || '').split(path.delimiter)) {
                const candidate = path.join(dir, binPath)
                try {
                    await fs.promises.access(candidate, fs.constants.X_OK)
                    binPath = candidate
                    break
                } catch {}
            }
        }
        parts.push(await this._statFingerprint(binPath))
        const coreDir = path.join(
            os.homedir(), '.arduino15', 'packages', 'rp2040', 'hardware', 'rp2040',
        )
        parts.push(await this._statFingerprint(coreDir))
        if (this.libraries) {
            const files = []
            const walk = async (dir) => {
                let entries
                try {
                    entries = await fs.promises.readdir(dir, { withFileTypes: true })
                } catch {
                    files.push(`${dir}:missing`)
                    return
                }
                entries.sort((a, b) => a.name.localeCompare(b.name))
                for (const entry of entries) {
                    const child = path.join(dir, entry.name)
                    if (entry.isDirectory()) await walk(child)
                    else if (entry.isFile()) files.push(await this._statFingerprint(child))
                }
            }
            await walk(this.libraries)
            parts.push(...files)
        }
        return parts.join('\n')
    }

    async _cacheKey(request) {
        const hash = crypto.createHash('sha256')
        hash.update(await this._toolchainFingerprint())
        hash.update('\0')
        hash.update(request.fqbn)
        const sorted = [...request.files].sort((a, b) => a.name.localeCompare(b.name))
        for (const file of sorted) {
            hash.update('\0')
            hash.update(file.name)
            hash.update('\0')
            hash.update(file.source)
        }
        return hash.digest('hex')
    }

    async _readCache(key) {
        try {
            const uf2 = await fs.promises.readFile(path.join(this.cacheDir, `${key}.uf2`))
            if (!validateUf2Buffer(uf2)) return null
            let log = ''
            try {
                log = await fs.promises.readFile(path.join(this.cacheDir, `${key}.log`), 'utf8')
            } catch {}
            return { uf2, log }
        } catch {
            return null
        }
    }

    async _writeCache(key, uf2, log) {
        try {
            await fs.promises.mkdir(this.cacheDir, { recursive: true })
            const suffix = `.tmp-${process.pid}-${Date.now()}`
            const uf2Tmp = path.join(this.cacheDir, `${key}.uf2${suffix}`)
            const logTmp = path.join(this.cacheDir, `${key}.log${suffix}`)
            await fs.promises.writeFile(uf2Tmp, uf2)
            await fs.promises.writeFile(logTmp, log)
            await fs.promises.rename(logTmp, path.join(this.cacheDir, `${key}.log`))
            // The .uf2 lands last (atomic rename): its presence in the
            // cache always means a complete entry.
            await fs.promises.rename(uf2Tmp, path.join(this.cacheDir, `${key}.uf2`))
        } catch {}
    }

    // A BOOTSEL drive the OS has not auto-mounted is invisible to the
    // folder scan above. On Linux, ask udisks to mount the partition
    // labelled RP2350 (if any) and let the caller scan again. Best-effort:
    // any failure just leaves the existing no_bootloader_drive answer.
    async _tryMountBootloaderDrive() {
        let parsed
        try {
            const { stdout } = await execFileAsync(
                'lsblk', ['--json', '-o', 'NAME,LABEL,MOUNTPOINTS'], { timeout: 10000 },
            )
            parsed = JSON.parse(stdout)
        } catch {
            return
        }
        const partitions = []
        const walk = (devices) => {
            for (const dev of devices || []) {
                if (dev.label === 'RP2350' && !dev.mountpoints?.some(Boolean)) {
                    partitions.push(dev.name)
                }
                walk(dev.children)
            }
        }
        walk(parsed.blockdevices)
        for (const name of partitions) {
            try {
                await execFileAsync(
                    'udisksctl',
                    ['mount', '--block-device', path.join('/dev', name), '--no-user-interaction'],
                    { timeout: 15000 },
                )
            } catch {}
        }
    }

    _killChild(signal) {
        const child = this.child
        if (!child) return
        // The compiler spawns its own subprocesses; kill the whole group
        // (children are spawned detached) so nothing outlives a timeout.
        try {
            process.kill(-child.pid, signal)
        } catch {
            try { child.kill(signal) } catch {}
        }
    }

    stop() {
        this._killChild('SIGTERM')
        this.child = null
    }

    async handle(req, res) {
        if (req.method !== 'POST') {
            return sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
        }
        if (!isLocalRequest(req)) {
            console.error('[ViperIDE MCP] compile rejected: non-local Origin/Host')
            return sendJson(res, 403, { ok: false, error: 'forbidden' })
        }
        const contentType = req.headers['content-type'] || ''
        if (!contentType.toLowerCase().includes('application/json')) {
            return sendJson(res, 400, {
                ok: false, error: 'invalid_request', log: 'Content-Type must be application/json',
            })
        }

        let body
        try {
            const raw = await readBody(req)
            body = JSON.parse(raw)
        } catch (err) {
            if (err && err.status) {
                // For an oversized body, destroy the request only once the
                // 413 response has been flushed, so an endless upload is
                // cut off without truncating the response itself.
                if (err.status === 413) res.once('finish', () => req.destroy())
                return sendJson(res, err.status, { ok: false, error: err.error, log: err.log },
                    err.status === 413 ? { Connection: 'close' } : {})
            }
            return sendJson(res, 400, {
                ok: false, error: 'invalid_request', log: 'request body is not valid JSON',
            })
        }

        let request
        try {
            request = validateCompileRequest(body)
        } catch (err) {
            return sendJson(res, err.status || 400, {
                ok: false, error: err.error || 'invalid_request', log: err.log || String(err),
            })
        }

        // Result cache: the same sketch compiled twice (Verify, then Run)
        // is the common case, and a cold compile takes about a minute.
        const cacheKey = await this._cacheKey(request)
        const cached = await this._readCache(cacheKey)
        if (cached) {
            console.error(`[ViperIDE MCP] compile cache hit: ${request.fqbn}`)
            return sendJson(res, 200, {
                ok: true,
                filename: 'sketch.ino.uf2',
                size: cached.uf2.length,
                uf2: cached.uf2.toString('base64'),
                log: `${cached.log}\n(compiled result reused from cache)`,
                fqbn: request.fqbn,
            })
        }

        if (this.busy) {
            return sendJson(res, 429, { ok: false, error: 'busy' })
        }

        this.busy = true
        let tmpDir = null
        try {
            tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'riscfruit-compile-'))
            const sketchDir = path.join(tmpDir, 'sketch')
            const outDir = path.join(tmpDir, 'out')
            await fs.promises.mkdir(sketchDir)
            await fs.promises.mkdir(outDir)
            for (const file of request.files) {
                const ext = path.extname(file.name).toLowerCase()
                const dest = ext === '.ino'
                    ? path.join(sketchDir, 'sketch.ino')
                    : path.join(sketchDir, file.name)
                await fs.promises.writeFile(dest, file.source)
            }

            const args = ['compile', '--fqbn', request.fqbn, '--output-dir', outDir]
            if (this.libraries) args.push('--libraries', this.libraries)
            args.push(sketchDir)

            console.error(`[ViperIDE MCP] compile: ${request.fqbn} (${request.files.length} files)`)
            const result = await this._run(args)
            if (result.spawnError) {
                return sendJson(res, 503, {
                    ok: false, error: 'compiler_unavailable', log: result.spawnError,
                })
            }
            if (result.timedOut) {
                return sendJson(res, 200, { ok: false, error: 'timeout', log: result.log })
            }
            if (result.code !== 0) {
                return sendJson(res, 200, {
                    ok: false, error: 'compile_failed', exitCode: result.code, log: result.log,
                })
            }

            const uf2Path = path.join(outDir, 'sketch.ino.uf2')
            let uf2
            try {
                uf2 = await fs.promises.readFile(uf2Path)
            } catch {
                return sendJson(res, 200, {
                    ok: false, error: 'compile_failed',
                    log: `${result.log}\ncompiler did not produce sketch.ino.uf2`,
                })
            }
            await this._writeCache(cacheKey, uf2, result.log)
            return sendJson(res, 200, {
                ok: true,
                filename: 'sketch.ino.uf2',
                size: uf2.length,
                uf2: uf2.toString('base64'),
                log: result.log,
                fqbn: request.fqbn,
            })
        } catch (err) {
            console.error('[ViperIDE MCP] compile internal error:', err)
            return sendJson(res, 500, {
                ok: false, error: 'internal', log: String((err && err.message) || err),
            })
        } finally {
            this.busy = false
            this.child = null
            if (tmpDir) {
                await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
            }
        }
    }

    // Writes a compiled UF2 to a mounted RP2350 BOOTSEL drive on this
    // machine, so flashing needs no browser folder picker. The board must
    // already be in BOOTSEL mode; the UF2 magic is checked before writing,
    // and the write target must contain an RP2350 INFO_UF2.TXT.
    async handleFlash(req, res) {
        if (req.method !== 'POST') {
            return sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
        }
        if (!isLocalRequest(req)) {
            console.error('[ViperIDE MCP] flash rejected: non-local Origin/Host')
            return sendJson(res, 403, { ok: false, error: 'forbidden' })
        }
        const contentType = req.headers['content-type'] || ''
        if (!contentType.toLowerCase().includes('application/json')) {
            return sendJson(res, 400, {
                ok: false, error: 'invalid_request', log: 'Content-Type must be application/json',
            })
        }

        let body
        try {
            body = JSON.parse(await readBody(req, MAX_FLASH_BODY_BYTES))
        } catch (err) {
            if (err && err.status) {
                if (err.status === 413) res.once('finish', () => req.destroy())
                return sendJson(res, err.status, { ok: false, error: err.error, log: err.log },
                    err.status === 413 ? { Connection: 'close' } : {})
            }
            return sendJson(res, 400, {
                ok: false, error: 'invalid_request', log: 'request body is not valid JSON',
            })
        }

        const uf2 = (body && typeof body.uf2 === 'string')
            ? Buffer.from(body.uf2, 'base64')
            : null
        if (!uf2 || uf2.length < 512 || uf2.length > MAX_FLASH_BODY_BYTES) {
            return sendJson(res, 400, {
                ok: false, error: 'invalid_request', log: 'uf2 must be a base64 UF2 image',
            })
        }
        if (!validateUf2Buffer(uf2)) {
            return sendJson(res, 400, {
                ok: false, error: 'invalid_request', log: 'data is not a structurally valid UF2 image',
            })
        }

        if (this.flashBusy) {
            return sendJson(res, 429, { ok: false, error: 'busy' })
        }
        this.flashBusy = true
        try {
            let dir = await findBootloaderDrive(this.driveRoots)
            if (!dir && this.autoMount) {
                await this._tryMountBootloaderDrive()
                dir = await findBootloaderDrive(this.driveRoots)
            }
            if (!dir) {
                return sendJson(res, 404, {
                    ok: false, error: 'no_bootloader_drive',
                    log: 'No RP2350 BOOTSEL drive found. Hold the board button while plugging it in, then try again.',
                })
            }
            const dest = path.join(dir, 'sketch.ino.uf2')
            const handle = await fs.promises.open(dest, 'w')
            try {
                await handle.writeFile(uf2)
                await handle.sync().catch(() => {})
            } finally {
                // The bootloader reboots as soon as the copy lands, so a
                // close error here is the expected success signal on RP2.
                await handle.close().catch(() => {})
            }
            console.error(`[ViperIDE MCP] flash: wrote sketch.ino.uf2 (${uf2.length} bytes) to ${dir}`)
            return sendJson(res, 200, {
                ok: true, filename: 'sketch.ino.uf2', size: uf2.length, drive: path.basename(dir),
            })
        } catch (err) {
            console.error('[ViperIDE MCP] flash internal error:', err)
            return sendJson(res, 500, {
                ok: false, error: 'internal', log: String((err && err.message) || err),
            })
        } finally {
            this.flashBusy = false
        }
    }

    _run(args) {
        return new Promise((resolve) => {
            let log = ''
            let timedOut = false
            let settled = false
            const append = (chunk) => {
                log += chunk.toString()
                if (log.length > MAX_LOG_CHARS) log = log.slice(-MAX_LOG_CHARS)
            }

            let child
            try {
                child = spawn(this.bin, args, { shell: false, detached: true })
            } catch (err) {
                return resolve({ spawnError: String(err), log })
            }
            this.child = child

            let killTimer = null
            // Capture the child here: stop() nulls this.child, which must
            // not disarm the SIGTERM->SIGKILL escalation below.
            const killGroup = (signal) => {
                try {
                    process.kill(-child.pid, signal)
                } catch {
                    try { child.kill(signal) } catch {}
                }
            }
            const timer = setTimeout(() => {
                timedOut = true
                killGroup('SIGTERM')
                killTimer = setTimeout(() => killGroup('SIGKILL'), 5000)
            }, this.timeoutMs)

            const done = (result) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                if (killTimer) clearTimeout(killTimer)
                resolve(result)
            }

            child.stdout.on('data', append)
            child.stderr.on('data', append)
            child.on('error', (err) => done({ spawnError: String(err), log }))
            child.on('close', (code) => done({ code, timedOut, log }))
        })
    }
}
