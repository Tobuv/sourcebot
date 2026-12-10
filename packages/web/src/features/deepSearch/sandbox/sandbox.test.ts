import { describe, expect, it, vi } from "vitest";
import { runSandbox } from "./sandbox";

const run = (code: string, options: Partial<Parameters<typeof runSandbox>[0]> = {}) =>
    runSandbox({ code, hostFunctions: {}, ...options });

describe('runSandbox', () => {
    it('returns the JSON of the returned value, including Maps and Sets', async () => {
        const result = await run(`
            const counts = new Map([['a', 1]]);
            return { counts, tags: new Set(['x']), date: new Date(0) };
        `);
        expect(result.ok).toBe(true);
        expect(JSON.parse(result.result!)).toEqual({ counts: { a: 1 }, tags: ['x'], date: '1970-01-01T00:00:00.000Z' });
    });

    it('returns undefined when nothing is returned and captures console output', async () => {
        const result = await run(`console.log('hello', { a: 1 }); console.warn('careful');`);
        expect(result).toMatchObject({ ok: true, result: undefined, logs: ['hello {"a":1}', '[warn] careful'] });
    });

    it('calls host functions with JSON arguments, concurrently up to the limit', async () => {
        let active = 0;
        let maxActive = 0;
        const echo = vi.fn(async (args: unknown[]) => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active--;
            return { args };
        });

        const result = await run(`
            const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => sb.echo(n, 'x')));
            return results.map((r) => r.args[0]);
        `, { hostFunctions: { echo }, limits: { hostConcurrency: 2 } });

        expect(JSON.parse(result.result!)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(echo).toHaveBeenCalledTimes(6);
        expect(maxActive).toBe(2);
        expect(result.hostCalls).toBe(6);
    });

    it('turns host errors into catchable exceptions', async () => {
        const result = await run(`
            try { await sb.fail(); } catch (e) { return 'caught: ' + e.message; }
        `, { hostFunctions: { fail: async () => { throw new Error('repository not found'); } } });
        expect(JSON.parse(result.result!)).toBe('caught: repository not found');
    });

    it('enforces the host call limit', async () => {
        const result = await run(`for (let i = 0; i < 5; i++) { await sb.noop(); }`, {
            hostFunctions: { noop: async () => null },
            limits: { maxHostCalls: 3 },
        });
        expect(result.ok).toBe(false);
        expect(result.error).toContain('Too many sb calls');
    });

    it('has no access to the network, the file system, processes, timers or modules', async () => {
        const result = await run(`
            return [typeof fetch, typeof require, typeof process, typeof setTimeout, typeof XMLHttpRequest, typeof WebAssembly, typeof __host];
        `);
        expect(JSON.parse(result.result!)).toEqual(Array(7).fill('undefined'));

        const imported = await run(`const fs = await import('fs'); return fs;`);
        expect(imported.ok).toBe(false);
    });

    it('cannot replace or extend the host API', async () => {
        const result = await run(`
            'use strict';
            try { sb.search = () => 'hacked'; } catch (e) { return e.name; }
            return 'not frozen';
        `, { hostFunctions: { search: async () => [] } });
        expect(JSON.parse(result.result!)).toBe('TypeError');
    });

    it('stops code that runs too long', async () => {
        const result = await run(`while (true) {}`, { limits: { cpuTimeMs: 200 } });
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('CPU time limit') });
    });

    it('stops code that uses too much memory', async () => {
        const result = await run(`return new Array(5e7).fill(1).length;`, { limits: { memoryBytes: 32 * 1024 * 1024 } });
        expect(result.ok).toBe(false);
        expect(result.error).toContain('out of memory');
    });

    it('stops waiting for host calls when the time runs out', async () => {
        const result = await run(`await sb.hang();`, {
            hostFunctions: { hang: () => new Promise(() => undefined) },
            limits: { wallTimeMs: 100 },
        });
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('time limit') });
    });

    it('stops when the run is canceled', async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 20);
        const result = await run(`await sb.hang();`, {
            hostFunctions: { hang: () => new Promise(() => undefined) },
            abortSignal: controller.signal,
        });
        expect(result).toMatchObject({ ok: false, error: 'The analysis was canceled.' });
    });

    it('reports syntax and runtime errors with the line in the user code', async () => {
        const syntax = await run(`return (;`);
        expect(syntax).toMatchObject({ ok: false, error: expect.stringContaining('SyntaxError') });

        const runtime = await run(`const a = 1;\nnull.foo;`);
        expect(runtime.error).toMatch(/TypeError.*line 2/);
    });

    it('truncates large results and logs', async () => {
        const result = await run(`
            for (let i = 0; i < 100; i++) console.log('x'.repeat(100));
            return 'y'.repeat(1000);
        `, { limits: { maxResultChars: 100, maxLogChars: 500 } });
        expect(result.resultTruncated).toBe(true);
        expect(result.result).toHaveLength(100);
        expect(result.logsTruncated).toBe(true);
        expect(result.logs.length).toBeLessThanOrEqual(5);
    });

    it('keeps working after a run was stopped while a host call was pending', async () => {
        let finishLate: (() => void) | undefined;
        const stopped = await run(`await sb.slow(); while (true) {}`, {
            hostFunctions: { slow: () => new Promise((resolve) => { finishLate = () => resolve('late'); }) },
            limits: { wallTimeMs: 50 },
        });
        expect(stopped.ok).toBe(false);

        // The late result must not touch the abandoned interpreter.
        finishLate!();
        await new Promise((resolve) => setTimeout(resolve, 10));

        const next = await run(`return 1 + 1;`);
        expect(next).toMatchObject({ ok: true, result: '2' });
    });
});
