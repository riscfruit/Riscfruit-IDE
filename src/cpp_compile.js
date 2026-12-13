/*
 * SPDX-FileCopyrightText: 2024 Volodymyr Shymanskyy
 * SPDX-License-Identifier: MIT
 *
 * C++ (Arduino sketch) compilation against the local compile service: which
 * files count as C++, the RP2350 boards that can be compiled for, where the
 * service lives, and the POST /compile exchange itself. Pure logic - no DOM,
 * no imports - so it can be loaded and tested outside a page, like utils.js
 * and flasher/drive.js.
 *
 * The service is the MCP server's /compile endpoint when the page is served
 * by it (?mcp=1, same-origin), and a compile backend URL otherwise. Rollup
 * always substitutes COMPILE_BACKEND_URL (the configured URL, or ""), so the
 * typeof guard exists for running this module directly under Node, where
 * the identifier does not exist - exactly as utils.js guards CORS_PROXY_BLOB.
 */

const CPP_FILE_RE = /\.(?:ino|cpp|cc|cxx|c|h|hpp)$/i

export function isCppFile(fn) {
    return typeof fn === 'string' && CPP_FILE_RE.test(fn)
}

/*
 * The boards a sketch can be compiled for, as { id, label, fqbn }. The label
 * is the English fallback: ide.html carries the same wording in its <option>s
 * and other locales can translate from there. The settings select stores the
 * fqbn itself, so this list and ide.html have to agree.
 */
export const CPP_FQBNS = [
    { id: 'rp2350-riscv', label: 'RP2350 (RISC-V)', fqbn: 'rp2040:rp2040:generic_rp2350:arch=riscv,flash=2097152_0' },
    { id: 'rp2350-arm', label: 'RP2350 (ARM)', fqbn: 'rp2040:rp2040:generic_rp2350:arch=arm,flash=2097152_0' },
]

export function isCppFqbn(fqbn) {
    return CPP_FQBNS.some(board => board.fqbn === fqbn)
}

/*
 * Where POSTs go. Served by the local MCP server (?mcp=1) the service is
 * same-origin at /compile; otherwise the configured compile backend, if any.
 * Returns null when neither is available - the caller surfaces that as
 * 'compile service not configured' and must not attempt a fetch.
 *
 * `search` is the query string to look for mcp in; it defaults to the page's
 * own, and is a parameter only so tests can pass one without a window.
 */
export function resolveCompileUrl(search) {
    const query = (typeof search === 'string')
        ? search
        : (typeof window !== 'undefined' && window.location ? window.location.search : '')
    if (query && new URLSearchParams(query).has('mcp')) {
        return '/compile'
    }
    const backend = (typeof COMPILE_BACKEND_URL !== 'undefined') ? COMPILE_BACKEND_URL : ''
    return backend ? String(backend) : null
}

/*
 * Base64 to bytes by hand, sextet at a time. A UF2 is a few hundred KiB, so
 * the string-at-a-time String.fromCharCode(...bytes) idiom would overflow the
 * argument limit, and atob() bears chunking and btoa-style pitfalls of its
 * own; a plain loop has neither, and works under Node as well as in a page.
 * Standard and URL-safe alphabets are both accepted, padding optional.
 */
const B64_VALUES = (() => {
    const values = {}
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    for (let i = 0; i < alphabet.length; i++) {
        values[alphabet[i]] = i
    }
    values['-'] = 62
    values['_'] = 63
    return values
})()

export function decodeBase64(text) {
    const clean = String(text ?? '').replace(/\s+/g, '')
    const bytes = []
    let acc = 0
    let accBits = 0
    for (const ch of clean) {
        if (ch === '=') { break }
        const value = B64_VALUES[ch]
        if (value === undefined) {
            throw new Error(`Invalid base64 character: ${JSON.stringify(ch)}`)
        }
        acc = (acc << 6) | value
        accBits += 6
        if (accBits >= 8) {
            accBits -= 8
            bytes.push((acc >> accBits) & 0xff)
            acc &= (1 << accBits) - 1
        }
    }
    return new Uint8Array(bytes)
}

function basename(path) {
    return String(path).split('/').pop() || ''
}

/*
 * POSTs the sketch to the compile service: { fqbn, files: { basename: source } }.
 * Resolves to { ok: true, uf2Bytes, filename, log } on success, or a structured
 * { ok: false, error, log, exitCode? } mirroring the service's own error shapes
 * (plus 'compile service not configured' when there is nowhere to POST, which
 * never reaches fetch at all). `fetchImpl` is injectable for tests.
 */
export async function compileCpp({ url, files, fqbn, fetchImpl } = {}) {
    const compileUrl = (url === undefined || url === null) ? resolveCompileUrl() : url
    if (!compileUrl) {
        return { ok: false, error: 'compile service not configured', log: 'compile service not configured' }
    }
    if (typeof fqbn !== 'string' || !fqbn) {
        return { ok: false, error: 'invalid_request', log: 'No C++ board (fqbn) selected' }
    }
    if (!files || typeof files !== 'object') {
        return { ok: false, error: 'invalid_request', log: 'No sketch files to compile' }
    }
    const sketchFiles = {}
    for (const [path, source] of Object.entries(files)) {
        const name = basename(path)
        if (!name) { continue }
        if (typeof source !== 'string') {
            return { ok: false, error: 'invalid_request', log: `Sketch file ${name} is not text` }
        }
        sketchFiles[name] = source
    }
    if (!Object.keys(sketchFiles).length) {
        return { ok: false, error: 'invalid_request', log: 'No sketch files to compile' }
    }

    const doFetch = fetchImpl || globalThis.fetch
    if (typeof doFetch !== 'function') {
        return { ok: false, error: 'compile service not configured', log: 'compile service not configured' }
    }

    let response
    try {
        response = await doFetch(compileUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fqbn, files: sketchFiles }),
        })
    } catch (err) {
        return { ok: false, error: 'network_error', log: (err && err.message) || String(err) }
    }

    // Read the body once as text: a real Response body can only be consumed
    // once, so a json() attempt followed by text() would always fail.
    let body = null
    try {
        body = JSON.parse(await response.text())
    } catch (_err) {
        // Not JSON: body stays null and is reported below
    }
    if (!body || typeof body !== 'object') {
        return {
            ok: false,
            error: response.ok ? 'invalid_response' : 'http_error',
            log: `Compile service answered HTTP ${response.status ?? 'unknown'} without a JSON body`,
        }
    }
    if (body.ok !== true || !response.ok) {
        const failure = {
            ok: false,
            error: body.error || 'compile_failed',
            log: body.log || '',
        }
        if (body.exitCode !== undefined) { failure.exitCode = body.exitCode }
        return failure
    }

    let uf2Bytes
    try {
        uf2Bytes = decodeBase64(body.uf2)
        if (!uf2Bytes.length) throw new Error('empty UF2')
    } catch (err) {
        return { ok: false, error: 'invalid_response', log: `Cannot decode compiled UF2: ${(err && err.message) || err}` }
    }
    return {
        ok: true,
        uf2Bytes,
        filename: (typeof body.filename === 'string' ? basename(body.filename) : '') || 'sketch.ino.uf2',
        log: body.log || '',
    }
}

/* Bytes to base64, chunked so a UF2-sized input cannot overflow the call
   stack the way String.fromCharCode(...bytes) would. */
export function encodeBase64(bytes) {
    let binary = ''
    const CHUNK = 0x8000
    for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
    }
    return btoa(binary)
}

/* The flash endpoint lives next to the compile endpoint on the same service.
   Anything not ending in /compile has no defined flash counterpart, so it
   resolves to null (callers fall back to the picker/download path) rather
   than POSTing a UF2 at whatever the compile URL happened to be. */
export function flashUrlFor(compileUrl) {
    if (!compileUrl || !String(compileUrl).endsWith('/compile')) return null
    return String(compileUrl).slice(0, -'/compile'.length) + '/flash-bootloader'
}

/*
 * Asks the local compile service to write a compiled UF2 to a mounted
 * RP2350 BOOTSEL drive on the machine running the service. Resolves to the
 * service's {ok, ...} shape; {error: 'no_bootloader_drive'} when the board
 * is not in BOOTSEL mode, which the caller falls back from.
 */
export async function flashUf2({ url, uf2Bytes, fetchImpl } = {}) {
    const flashUrl = flashUrlFor(url)
    if (!flashUrl) {
        return { ok: false, error: 'compile service not configured', log: 'compile service not configured' }
    }
    if (!uf2Bytes || !uf2Bytes.length) {
        return { ok: false, error: 'invalid_request', log: 'No UF2 bytes to flash' }
    }
    const doFetch = fetchImpl || globalThis.fetch
    if (typeof doFetch !== 'function') {
        return { ok: false, error: 'compile service not configured', log: 'compile service not configured' }
    }
    let response
    try {
        response = await doFetch(flashUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uf2: encodeBase64(uf2Bytes) }),
        })
    } catch (err) {
        return { ok: false, error: 'network_error', log: (err && err.message) || String(err) }
    }
    let body = null
    try {
        body = JSON.parse(await response.text())
    } catch (_err) {
        // Not JSON: reported below from the status alone
    }
    if (!body || typeof body !== 'object') {
        return {
            ok: false,
            error: response.ok ? 'invalid_response' : 'http_error',
            log: `Compile service answered HTTP ${response.status ?? 'unknown'} without a JSON body`,
        }
    }
    if (body.ok !== true || !response.ok) {
        return { ok: false, error: body.error || 'flash_failed', log: body.log || '' }
    }
    return { ok: true, filename: body.filename || 'sketch.ino.uf2', size: body.size, drive: body.drive }
}
