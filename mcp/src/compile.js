import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

export const COMPILE_FQBNS = [
    'rp2040:rp2040:generic_rp2350:arch=riscv,flash=2097152_0',
    'rp2040:rp2040:generic_rp2350:arch=arm,flash=2097152_0',
]

const DEFAULT_FQBN = COMPILE_FQBNS[0]
const MAX_BODY_BYTES = 1024 * 1024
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
        return new URL(value).hostname
    } catch {
        return fallback
    }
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

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let total = 0
        req.on('data', (chunk) => {
            total += chunk.length
            if (total > MAX_BODY_BYTES) {
                chunks.length = 0
                reject({ status: 413, error: 'too_large', log: 'request body too large' })
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
    })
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
        this.busy = false
        this.child = null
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
            const timer = setTimeout(() => {
                timedOut = true
                this._killChild('SIGTERM')
                killTimer = setTimeout(() => this._killChild('SIGKILL'), 5000)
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
