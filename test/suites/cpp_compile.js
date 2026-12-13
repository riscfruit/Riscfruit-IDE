/*
 * SPDX-FileCopyrightText: 2024 Volodymyr Shymanskyy
 * SPDX-License-Identifier: MIT
 *
 * src/cpp_compile.js: which files are C++, the RP2350 boards offered for
 * them, where the compile service lives, and the POST /compile exchange -
 * all against an injected fake fetch. Nothing here touches the network, a
 * board, or the DOM.
 */

import { assert } from 'chai'
import fs from 'node:fs'
import {
    CPP_FQBNS, isCppFile, isCppFqbn, resolveCompileUrl, decodeBase64, compileCpp,
    encodeBase64, flashUrlFor, flashUf2,
} from '../../src/cpp_compile.js'

const RISCV_FQBN = 'rp2040:rp2040:generic_rp2350:arch=riscv,flash=2097152_0'
const ARM_FQBN = 'rp2040:rp2040:generic_rp2350:arch=arm,flash=2097152_0'
const COMPILE_URL = 'https://compile.example/compile'

function fakeFetch(body, { status = 200, ok = null } = {}) {
    const calls = []
    const fetchImpl = async (url, options) => {
        calls.push({ url, options })
        return { ok: ok ?? (status >= 200 && status < 300), status, text: async () => JSON.stringify(body) }
    }
    return { fetchImpl, calls }
}

function bytesEqual(actual, expected) {
    assert.instanceOf(actual, Uint8Array)
    assert.isTrue(Buffer.from(actual).equals(Buffer.from(expected)),
        `expected ${expected.length} bytes, got ${actual.length} bytes with different content`)
}

describe('C++ compile client', () => {

    describe('isCppFile', () => {
        it('recognises sketches and C/C++ sources and headers', () => {
            for (const fn of ['sketch.ino', 'main.cpp', 'main.cc', 'main.cxx', 'main.c', 'pin.h', 'pin.hpp',
                             '/folder/sketch.ino', '/folder/sub/main.cpp', 'Sketch.INO', 'MAIN.CPP']) {
                assert.isTrue(isCppFile(fn), fn)
            }
        })

        it('rejects everything else, including near misses', () => {
            for (const fn of ['main.py', 'notes.txt', 'Makefile', 'file.cpp.txt', 'file.cpy', 'file.',
                             'folder.cpp/file.txt', 'cpp', '']) {
                assert.isFalse(isCppFile(fn), fn)
            }
            for (const fn of [null, undefined, 42, {}]) {
                assert.isFalse(isCppFile(fn), String(fn))
            }
        })
    })

    describe('CPP_FQBNS', () => {
        it('is exactly the two RP2350 boards, RISC-V first', () => {
            assert.deepStrictEqual(CPP_FQBNS, [
                { id: 'rp2350-riscv', label: 'RP2350 (RISC-V)', fqbn: RISCV_FQBN },
                { id: 'rp2350-arm', label: 'RP2350 (ARM)', fqbn: ARM_FQBN },
            ])
        })

        it('matches the settings select options in ide.html', () => {
            const html = fs.readFileSync(new URL('../../src/ide.html', import.meta.url), 'utf8')
            for (const board of CPP_FQBNS) {
                assert.include(html, `value="${board.fqbn}"`, board.fqbn)
            }
        })

        it('is what the settings select offers, and nothing else is a C++ fqbn', () => {
            assert.isTrue(isCppFqbn(RISCV_FQBN))
            assert.isTrue(isCppFqbn(ARM_FQBN))
            assert.isFalse(isCppFqbn('rp2040:rp2040:generic_rp2350:arch=riscv,flash=4194304_0'))
            assert.isFalse(isCppFqbn(''))
            assert.isFalse(isCppFqbn(undefined))
        })
    })

    describe('resolveCompileUrl', () => {
        it('uses the same-origin endpoint when served by the MCP server', () => {
            assert.strictEqual(resolveCompileUrl('?mcp=1'), '/compile')
            assert.strictEqual(resolveCompileUrl('?foo=2&mcp=1'), '/compile')
        })

        it('returns null when served neither way', () => {
            assert.isNull(resolveCompileUrl(''))
            assert.isNull(resolveCompileUrl('?foo=2'))
            assert.isNull(resolveCompileUrl())
        })
    })

    describe('decodeBase64', () => {
        it('round-trips every padding shape', () => {
            for (const bytes of [[], [0x41], [0x41, 0x42], [0x41, 0x42, 0x43], [0, 255, 128, 1, 2, 3, 4]]) {
                const data = new Uint8Array(bytes)
                bytesEqual(decodeBase64(Buffer.from(data).toString('base64')), data)
            }
        })

        it('round-trips a ~350KB UF2', () => {
            const data = Uint8Array.from({ length: 350 * 1024 }, (_, i) => (i * 31 + (i >> 8)) & 0xff)
            bytesEqual(decodeBase64(Buffer.from(data).toString('base64')), data)
        })

        it('rejects characters outside the alphabet', () => {
            assert.throws(() => decodeBase64('aGVsbG8*'), /Invalid base64/)
        })

        it('encodeBase64 round-trips through decodeBase64', () => {
            for (const len of [0, 1, 2, 3, 100, 350 * 1024]) {
                const data = Uint8Array.from({ length: len }, (_, i) => (i * 13 + (i >> 7)) & 0xff)
                bytesEqual(decodeBase64(encodeBase64(data)), data)
            }
        })
    })

    describe('flashUf2', () => {
        it('derives the flash URL from the compile URL', () => {
            assert.strictEqual(flashUrlFor('/compile'), '/flash-bootloader')
            assert.strictEqual(flashUrlFor('https://example.com/compile'), 'https://example.com/flash-bootloader')
            assert.isNull(flashUrlFor(null))
            assert.isNull(flashUrlFor(''))
            assert.isNull(flashUrlFor('https://example.com/custom'))
            assert.isNull(flashUrlFor('https://example.com/compile/'))
        })

        it('POSTs the UF2 and returns the drive result', async () => {
            const uf2 = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff)
            const { fetchImpl, calls } = fakeFetch({ ok: true, filename: 'sketch.ino.uf2', size: 512, drive: 'RP2350' })
            const result = await flashUf2({ url: '/compile', uf2Bytes: uf2, fetchImpl })
            assert.deepStrictEqual(result, { ok: true, filename: 'sketch.ino.uf2', size: 512, drive: 'RP2350' })
            assert.strictEqual(calls[0].url, '/flash-bootloader')
            bytesEqual(decodeBase64(JSON.parse(calls[0].options.body).uf2), uf2)
        })

        it('passes a no_bootloader_drive answer through', async () => {
            const { fetchImpl } = fakeFetch(
                { ok: false, error: 'no_bootloader_drive', log: 'not in BOOTSEL\n' },
                { status: 404 })
            const result = await flashUf2({ url: '/compile', uf2Bytes: new Uint8Array([1, 2, 3]), fetchImpl })
            assert.deepStrictEqual(result, { ok: false, error: 'no_bootloader_drive', log: 'not in BOOTSEL\n' })
        })

        it('refuses empty bytes without fetching', async () => {
            const { fetchImpl, calls } = fakeFetch({ ok: true })
            const result = await flashUf2({ url: '/compile', uf2Bytes: new Uint8Array(0), fetchImpl })
            assert.isFalse(result.ok)
            assert.strictEqual(result.error, 'invalid_request')
            assert.strictEqual(calls.length, 0)
        })
    })

    describe('compileCpp', () => {
        const files = { 'sketch.ino': 'void setup() {}\nvoid loop() {}\n' }

        it('POSTs { fqbn, files } and returns the decoded UF2', async () => {
            const uf2 = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff)
            const { fetchImpl, calls } = fakeFetch({
                ok: true, filename: 'sketch.ino.uf2', size: uf2.length,
                uf2: Buffer.from(uf2).toString('base64'), log: 'Sketch uses 123 bytes\n', fqbn: RISCV_FQBN,
            })

            const result = await compileCpp({
                url: COMPILE_URL,
                files: { '/sketch/sketch.ino': files['sketch.ino'], '/sketch/helper.cpp': 'int helper() { return 1; }\n' },
                fqbn: RISCV_FQBN,
                fetchImpl,
            })

            assert.isTrue(result.ok)
            bytesEqual(result.uf2Bytes, uf2)
            assert.strictEqual(result.filename, 'sketch.ino.uf2')
            assert.strictEqual(result.log, 'Sketch uses 123 bytes\n')

            assert.strictEqual(calls.length, 1)
            assert.strictEqual(calls[0].url, COMPILE_URL)
            assert.strictEqual(calls[0].options.method, 'POST')
            assert.deepStrictEqual(JSON.parse(calls[0].options.body), {
                fqbn: RISCV_FQBN,
                files: {
                    'sketch.ino': files['sketch.ino'],
                    'helper.cpp': 'int helper() { return 1; }\n',
                },
            })
        })

        it('decodes a ~350KB UF2 from the service', async () => {
            const uf2 = Uint8Array.from({ length: 350 * 1024 }, (_, i) => (i * 17 + (i >> 10)) & 0xff)
            const { fetchImpl } = fakeFetch({
                ok: true, filename: 'sketch.ino.uf2', size: uf2.length,
                uf2: Buffer.from(uf2).toString('base64'), log: '',
            })

            const result = await compileCpp({ url: COMPILE_URL, files, fqbn: ARM_FQBN, fetchImpl })

            assert.isTrue(result.ok)
            bytesEqual(result.uf2Bytes, uf2)
        })

        it('passes a compile_failed answer through untouched', async () => {
            const { fetchImpl } = fakeFetch(
                { ok: false, error: 'compile_failed', log: 'sketch.ino:1: error: expected ;\n', exitCode: 1 },
                { status: 200 })

            const result = await compileCpp({ url: COMPILE_URL, files, fqbn: RISCV_FQBN, fetchImpl })

            assert.deepStrictEqual(result, {
                ok: false, error: 'compile_failed', log: 'sketch.ino:1: error: expected ;\n', exitCode: 1,
            })
        })

        it('passes an HTTP error shape through untouched', async () => {
            const { fetchImpl } = fakeFetch(
                { ok: false, error: 'busy', log: 'a compile is already running\n' },
                { status: 429 })

            const result = await compileCpp({ url: '/compile', files, fqbn: ARM_FQBN, fetchImpl })

            assert.deepStrictEqual(result, { ok: false, error: 'busy', log: 'a compile is already running\n' })
        })

        it('never fetches when no compile URL is configured', async () => {
            const { fetchImpl, calls } = fakeFetch({ ok: true })
            for (const url of [null, '']) {
                const result = await compileCpp({ url, files, fqbn: RISCV_FQBN, fetchImpl })
                assert.isFalse(result.ok)
                assert.strictEqual(result.error, 'compile service not configured')
                assert.include(result.log, 'compile service not configured')
            }
            const unconfigured = await compileCpp({ files, fqbn: RISCV_FQBN, fetchImpl })
            assert.strictEqual(unconfigured.error, 'compile service not configured')
            assert.strictEqual(calls.length, 0)
        })

        it('refuses an empty fqbn or an empty sketch without fetching', async () => {
            const { fetchImpl, calls } = fakeFetch({ ok: true })

            const noBoard = await compileCpp({ url: COMPILE_URL, files, fqbn: '', fetchImpl })
            assert.deepStrictEqual({ ok: noBoard.ok, error: noBoard.error }, { ok: false, error: 'invalid_request' })

            const noFiles = await compileCpp({ url: COMPILE_URL, files: {}, fqbn: RISCV_FQBN, fetchImpl })
            assert.deepStrictEqual({ ok: noFiles.ok, error: noFiles.error }, { ok: false, error: 'invalid_request' })

            assert.strictEqual(calls.length, 0)
        })

        it('rejects an empty UF2 from the service', async () => {
            const { fetchImpl } = fakeFetch({ ok: true, filename: 'sketch.ino.uf2', uf2: '', log: '' })
            const result = await compileCpp({ url: COMPILE_URL, files, fqbn: RISCV_FQBN, fetchImpl })
            assert.isFalse(result.ok)
            assert.strictEqual(result.error, 'invalid_response')
        })

        it('reports a failed fetch instead of throwing', async () => {
            const fetchImpl = async () => { throw new Error('connection refused') }
            const result = await compileCpp({ url: COMPILE_URL, files, fqbn: RISCV_FQBN, fetchImpl })
            assert.isFalse(result.ok)
            assert.strictEqual(result.error, 'network_error')
            assert.include(result.log, 'connection refused')
        })
    })
})
