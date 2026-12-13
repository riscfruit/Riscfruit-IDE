#!/usr/bin/env node

/**
 * Test for the POST /compile endpoint (C++ compile bridge).
 *
 * Usage:
 *   node mcp/test/compile.js
 *
 * Uses a fake arduino-cli stub, so no toolchain or hardware is needed.
 * A real-toolchain smoke test is intentionally left to manual runs with
 * VIPERIDE_COMPILE_BIN pointed at arduino-cli.
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { IDEServer } from '../src/ide-server.js'
import { COMPILE_FQBNS } from '../src/compile.js'
import { CPP_FQBNS } from '../../src/cpp_compile.js'

let passed = 0
let failed = 0

async function test(name, fn) {
    try {
        await fn()
        passed++
        console.log(`  PASS  ${name}`)
    } catch (err) {
        failed++
        console.log(`  FAIL  ${name}: ${err.message}`)
    }
}

function assert(condition, msg) {
    if (!condition) throw new Error(msg || 'Assertion failed')
}

function request(port, { method = 'POST', headers = {}, body = '', reqPath = '/compile' } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, path: reqPath, method, headers,
        }, (res) => {
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8')
                let json = null
                try { json = JSON.parse(text) } catch {}
                resolve({ status: res.statusCode, json, text })
            })
        })
        req.on('error', reject)
        req.end(body)
    })
}

function post(port, body, headers = {}) {
    return request(port, {
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    })
}

function postFlash(port, body, headers = {}) {
    return request(port, {
        reqPath: '/flash-bootloader',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    })
}

let stubCount = 0
function makeStub(dir, script) {
    const bin = path.join(dir, `fake-arduino-cli-${stubCount++}`)
    fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`)
    fs.chmodSync(bin, 0o755)
    return bin
}

async function startServer(bin, timeoutMs, compileExtra = {}) {
    const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'riscfruit-compile-test-'))
    fs.writeFileSync(path.join(buildDir, 'index.html'), '<title>test</title>')
    const server = new IDEServer(buildDir, { compile: { bin, timeoutMs, ...compileExtra } })
    const port = await server.start()
    return { server, port, buildDir }
}

function fakeUf2() {
    const buf = Buffer.alloc(512, 0x41)
    buf.writeUInt32LE(0x0a324655, 0)
    buf.writeUInt32LE(0x9e5d5157, 4)
    buf.writeUInt32LE(0x0ab16f30, 508)
    return buf
}

// Shell snippet emitting the same 512-byte valid UF2 block as fakeUf2().
const FAKE_UF2_SHELL = `{ printf 'UF2\\n\\127Q\\135\\236'; head -c 500 /dev/zero | tr '\\0' 'A'; printf '\\060\\157\\261\\012'; } > "$out/sketch.ino.uf2"`

async function stopServer({ server, buildDir }) {
    await server.stop()
    fs.rmSync(buildDir, { recursive: true, force: true })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'riscfruit-compile-stubs-'))

const okStub = makeStub(tmp, `
out=""
while [ $# -gt 0 ]; do
  case "$1" in --output-dir) out="$2"; shift 2 ;; *) shift ;; esac
done
mkdir -p "$out"
${FAKE_UF2_SHELL}
echo "Sketch uses 100 bytes"
`)

const failStub = makeStub(tmp, `
echo "error: boom marker" >&2
exit 1
`)

const sleepStub = makeStub(tmp, `
sleep 5
`)

const sketch = { files: { 'sketch.ino': 'void setup() {}\nvoid loop() {}\n' } }

console.log('compile endpoint tests:')

await test('frontend and backend FQBN lists agree', async () => {
    assert(
        JSON.stringify(CPP_FQBNS.map((b) => b.fqbn)) === JSON.stringify(COMPILE_FQBNS),
        `frontend ${CPP_FQBNS.map((b) => b.fqbn)} != backend ${COMPILE_FQBNS}`,
    )
})

{
    const ctx = await startServer(okStub)
    try {
        await test('success returns base64 uf2', async () => {
            const res = await post(ctx.port, sketch)
            assert(res.status === 200, `status ${res.status}`)
            assert(res.json.ok === true, `body ${res.text}`)
            assert(res.json.filename === 'sketch.ino.uf2', 'filename')
            assert(
                Buffer.from(res.json.uf2, 'base64').equals(fakeUf2()),
                'uf2 bytes',
            )
            assert(res.json.log.includes('Sketch uses 100 bytes'), 'log passthrough')
        })

        await test('unsupported fqbn rejected', async () => {
            const res = await post(ctx.port, { ...sketch, fqbn: 'evil:board:1' })
            assert(res.status === 400 && res.json.error === 'invalid_request', res.text)
        })

        await test('missing .ino rejected', async () => {
            const res = await post(ctx.port, { files: { 'main.cpp': 'int main() {}' } })
            assert(res.status === 400 && res.json.error === 'invalid_request', res.text)
        })

        await test('two .ino files rejected', async () => {
            const res = await post(ctx.port, {
                files: { 'sketch.ino': 'void setup() {}', 'other.ino': 'void setup() {}' },
            })
            assert(res.status === 400 && res.json.error === 'invalid_request', res.text)
        })

        await test('.cxx sibling accepted', async () => {
            const res = await post(ctx.port, {
                files: { 'sketch.ino': 'void setup() {}', 'helper.cxx': 'int helper() { return 1; }' },
            })
            assert(res.status === 200 && res.json.ok === true, res.text)
        })

        await test('path traversal filename rejected', async () => {
            const res = await post(ctx.port, {
                files: { 'sketch.ino': 'void setup() {}', '../evil.cpp': 'x' },
            })
            assert(res.status === 400 && res.json.error === 'invalid_request', res.text)
        })

        await test('evil Origin rejected', async () => {
            const res = await post(ctx.port, sketch, { Origin: 'https://evil.example' })
            assert(res.status === 403 && res.json.error === 'forbidden', res.text)
        })

        await test('evil Host rejected', async () => {
            const res = await post(ctx.port, sketch, { Host: 'evil.example' })
            assert(res.status === 403 && res.json.error === 'forbidden', res.text)
        })

        await test('non-JSON content type rejected', async () => {
            const res = await request(ctx.port, {
                headers: { 'Content-Type': 'text/plain' },
                body: JSON.stringify(sketch),
            })
            assert(res.status === 400 && res.json.error === 'invalid_request', res.text)
        })

        await test('malformed JSON rejected', async () => {
            const res = await post(ctx.port, '{nope')
            assert(res.status === 400 && res.json.error === 'invalid_request', res.text)
        })

        await test('oversized body rejected', async () => {
            const big = JSON.stringify({ files: { 'sketch.ino': 'x'.repeat(1024 * 1024 + 16) } })
            const res = await post(ctx.port, big)
            assert(res.status === 413 && res.json.error === 'too_large', res.text)
        })

        await test('GET rejected', async () => {
            const res = await request(ctx.port, { method: 'GET' })
            assert(res.status === 405 && res.json.error === 'method_not_allowed', res.text)
        })
    } finally {
        await stopServer(ctx)
    }

    const failCtx = await startServer(failStub)
    try {
        await test('compiler failure returns log', async () => {
            const res = await post(failCtx.port, sketch)
            assert(res.status === 200, `status ${res.status}`)
            assert(res.json.ok === false && res.json.error === 'compile_failed', res.text)
            assert(res.json.exitCode === 1, 'exitCode')
            assert(res.json.log.includes('boom marker'), 'log contains marker')
        })
    } finally {
        await stopServer(failCtx)
    }

    const slowCtx = await startServer(sleepStub, 300)
    try {
        await test('timeout kills compile', async () => {
            const res = await post(slowCtx.port, sketch)
            assert(res.status === 200, `status ${res.status}`)
            assert(res.json.ok === false && res.json.error === 'timeout', res.text)
        })
    } finally {
        await stopServer(slowCtx)
    }

    const missingCtx = await startServer('/nonexistent/arduino-cli-riscfruit-test')
    try {
        await test('missing compiler binary is a 503', async () => {
            const res = await post(missingCtx.port, sketch)
            assert(res.status === 503 && res.json.error === 'compiler_unavailable', res.text)
        })
    } finally {
        await stopServer(missingCtx)
    }

    const busyCtx = await startServer(sleepStub, 1500)
    try {
        await test('concurrent compile gets 429 busy', async () => {
            const first = post(busyCtx.port, sketch)
            await new Promise((r) => setTimeout(r, 300))
            const res = await post(busyCtx.port, sketch)
            assert(res.status === 429 && res.json.error === 'busy', res.text)
            const firstRes = await first
            assert(firstRes.json.ok === false && firstRes.json.error === 'timeout', firstRes.text)
        })
    } finally {
        await stopServer(busyCtx)
    }

    const badTmpCtx = await startServer(okStub)
    try {
        await test('temp-dir failure is a 500, not a hang', async () => {
            const previous = process.env.TMPDIR
            process.env.TMPDIR = '/definitely/not/a/real/dir-riscfruit-test'
            try {
                const unique = { files: { 'sketch.ino': `// internal-test-${Date.now()}\nvoid setup() {}\n` } }
                const res = await post(badTmpCtx.port, unique)
                assert(res.status === 500 && res.json.error === 'internal', res.text)
            } finally {
                if (previous === undefined) delete process.env.TMPDIR
                else process.env.TMPDIR = previous
            }
        })
    } finally {
        await stopServer(badTmpCtx)
    }

    // Same sketch twice: the compiler must run only once (result cache).
    const countFile = path.join(tmp, 'compile-count.txt')
    const countStub = makeStub(tmp, `
echo x >> ${countFile}
out=""
while [ $# -gt 0 ]; do
  case "$1" in --output-dir) out="$2"; shift 2 ;; *) shift ;; esac
done
mkdir -p "$out"
${FAKE_UF2_SHELL}
echo "Sketch uses 100 bytes"
`)
    const cacheCtx = await startServer(countStub)
    try {
        await test('identical second compile hits the cache', async () => {
            const unique = { files: { 'sketch.ino': `// cache-test-${Date.now()}\nvoid setup() {}\n` } }
            const first = await post(cacheCtx.port, unique)
            assert(first.status === 200 && first.json.ok === true, first.text)
            const second = await post(cacheCtx.port, unique)
            assert(second.status === 200 && second.json.ok === true, second.text)
            assert(second.json.log.includes('reused from cache'), second.text)
            const runs = fs.readFileSync(countFile, 'utf8').trim().split('\n').length
            assert(runs === 1, `compiler ran ${runs} times`)
        })
    } finally {
        await stopServer(cacheCtx)
    }

    // Direct BOOTSEL-drive flashing against a fake drive directory.
    const flashRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'riscfruit-flash-test-'))
    const driveDir = path.join(flashRoot, 'user', 'RP2350')
    fs.mkdirSync(driveDir, { recursive: true })
    fs.writeFileSync(path.join(driveDir, 'INFO_UF2.TXT'), 'Model: Raspberry Pi RP2350\nBoard-ID: RP2350\n')
    const flashCtx = await startServer(okStub, undefined, { driveRoots: [flashRoot] })
    try {
        await test('flash writes UF2 to the RP2350 drive', async () => {
            const uf2 = fakeUf2()
            const res = await postFlash(flashCtx.port, { uf2: uf2.toString('base64') })
            assert(res.status === 200 && res.json.ok === true, res.text)
            const written = fs.readFileSync(path.join(driveDir, 'sketch.ino.uf2'))
            assert(written.equals(uf2), 'written bytes match')
        })

        await test('flash rejects non-UF2 data', async () => {
            const res = await postFlash(flashCtx.port, { uf2: Buffer.from('nope').toString('base64') })
            assert(res.status === 400 && res.json.error === 'invalid_request', res.text)
        })

        await test('flash rejects evil Origin', async () => {
            const res = await postFlash(flashCtx.port,
                { uf2: fakeUf2().toString('base64') }, { Origin: 'https://evil.example' })
            assert(res.status === 403 && res.json.error === 'forbidden', res.text)
        })
    } finally {
        await stopServer(flashCtx)
    }

    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'riscfruit-flash-empty-'))
    const noDriveCtx = await startServer(okStub, undefined, { driveRoots: [emptyRoot], autoMount: false })
    try {
        await test('flash without a drive is a clean 404', async () => {
            const res = await postFlash(noDriveCtx.port, { uf2: fakeUf2().toString('base64') })
            assert(res.status === 404 && res.json.error === 'no_bootloader_drive', res.text)
        })
    } finally {
        await stopServer(noDriveCtx)
        fs.rmSync(emptyRoot, { recursive: true, force: true })
    }
    fs.rmSync(flashRoot, { recursive: true, force: true })
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
