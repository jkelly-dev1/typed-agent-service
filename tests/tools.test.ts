import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { evaluate } from '../src/tools/calculator.js';
import { ToolRegistry, defineTool } from '../src/tools/registry.js';
import { convert } from '../src/tools/units.js';
import { buildRegistry } from '../src/server.js';

describe('calculator parser', () => {
  it('applies operator precedence', () => {
    expect(evaluate('2 + 3 * 4')).toBe(14);
    expect(evaluate('(2 + 3) * 4')).toBe(20);
  });

  it('handles power right-associatively and unary minus', () => {
    expect(evaluate('2 ^ 3 ^ 2')).toBe(512); // 2^(3^2), not (2^3)^2
    expect(evaluate('-3 + 5')).toBe(2);
    expect(evaluate('10 % 4')).toBe(2);
  });

  it('gives unary minus lower precedence than power', () => {
    expect(evaluate('-2 ^ 2')).toBe(-4);
    expect(evaluate('(-2) ^ 2')).toBe(4);
    expect(evaluate('2 ^ -1')).toBe(0.5);
    expect(evaluate('2 * -3')).toBe(-6);
  });

  it('rejects malformed input instead of guessing', () => {
    expect(() => evaluate('2 +')).toThrow();
    expect(() => evaluate('(2 + 3')).toThrow(/parenthesis/);
    expect(() => evaluate('2; process.exit()')).toThrow();
    expect(() => evaluate('1 / 0')).toThrow(/zero/i);
  });

  it('refuses code with its own message and runs none of it', () => {
    const probe = globalThis as { calculatorProbe?: number };
    for (const code of ['2; globalThis.calculatorProbe = 1', '(globalThis.calculatorProbe = 1)', 'globalThis.calculatorProbe = 1']) {
      expect(() => evaluate(code)).toThrow(/^(Unexpected character|Expected a number)/);
      expect(probe.calculatorProbe).toBeUndefined();
    }
  });
});

describe('unit conversion', () => {
  it('converts within a quantity', () => {
    expect(convert(10, 'km', 'mi')).toBeCloseTo(6.21371, 4);
    expect(convert(1, 'lb', 'g')).toBeCloseTo(453.59237, 4);
  });

  it('converts temperature with affine formulas', () => {
    expect(convert(100, 'c', 'f')).toBeCloseTo(212, 6);
    expect(convert(0, 'c', 'k')).toBeCloseTo(273.15, 6);
  });

  it('refuses cross-quantity conversion', () => {
    expect(() => convert(1, 'kg', 'm')).toThrow(/Cannot convert/);
  });

  it('refuses a temperature below absolute zero instead of converting it', () => {
    expect(() => convert(-500, 'c', 'k')).toThrow(/absolute zero/);
    expect(() => convert(-1, 'k', 'c')).toThrow(/absolute zero/);
    expect(convert(-273.15, 'c', 'k')).toBeCloseTo(0, 9);
  });
});

describe('tool registry (Zod boundary)', () => {
  const registry = buildRegistry();

  it('executes a valid call', async () => {
    const run = await registry.run('calculator', { expression: '6 * 7' });
    expect(run).toEqual({ ok: true, result: '6 * 7 = 42' });
  });

  it('rejects schema-invalid input before the executor sees it', async () => {
    const run = await registry.run('calculator', { expression: 42 });
    expect(run.ok).toBe(false);
    if (!run.ok) {
      expect(run.errorCode).toBe('invalid_input');
      expect(run.error).toMatch(/expression/);
    }
  });

  it('never calls the executor with input the schema refuses, an unknown key included', async () => {
    const seen: unknown[] = [];
    const strict = new ToolRegistry().register(
      defineTool({
        name: 'probe',
        description: 'records its input',
        schema: z.strictObject({ n: z.number() }),
        execute: (input) => {
          seen.push(input);
          return 'ran';
        },
      }),
    );
    for (const input of [{ n: 'x' }, {}, null, '{broken', { n: 1, extra: true }]) {
      expect(await strict.run('probe', input)).toMatchObject({ ok: false, errorCode: 'invalid_input' });
    }
    expect(seen).toEqual([]);
    expect(await strict.run('probe', { n: 1 })).toEqual({ ok: true, result: 'ran' });
    expect(seen).toEqual([{ n: 1 }]);
  });

  it('refuses an unknown key on every built-in tool, as the JSON Schema it sends says', async () => {
    const inputs = {
      calculator: { expression: '1+1' },
      unit_convert: { value: 1, from: 'km', to: 'm' },
      glossary_lookup: { term: 'guardrail' },
    };
    for (const spec of registry.specs()) {
      const input = inputs[spec.name as keyof typeof inputs];
      expect(spec.inputSchema).toMatchObject({ additionalProperties: false });
      expect((await registry.run(spec.name, input)).ok).toBe(true);
      expect(await registry.run(spec.name, { ...input, extra: 1 })).toMatchObject({ errorCode: 'invalid_input' });
    }
  });

  it('reports a small conversion as itself and refuses one that is not finite', async () => {
    const run = (value: number, from: string, to: string) => registry.run('unit_convert', { value, from, to });
    expect(await run(0.1, 'mg', 'kg')).toEqual({ ok: true, result: '0.1 mg = 1e-7 kg' });
    expect(await run(1, 'mm', 'mi')).toEqual({ ok: true, result: '1 mm = 6.213712e-7 mi' });
    expect(await run(10, 'km', 'mi')).toEqual({ ok: true, result: '10 km = 6.213712 mi' });
    expect(await run(-459.67, 'f', 'k')).toEqual({ ok: true, result: '-459.67 f = 0 k' });
    expect(await run(1e303, 'm', 'm')).toEqual({ ok: true, result: '1e+303 m = 1e+303 m' });
    expect(await run(1e308, 'km', 'mm')).toMatchObject({ ok: false, errorCode: 'execution_failed' });
  });

  it('rejects unknown tools', async () => {
    const run = await registry.run('rm_rf', {});
    expect(run).toMatchObject({ ok: false, errorCode: 'unknown_tool' });
  });

  it('captures executor failures as data, not crashes', async () => {
    const run = await registry.run('calculator', { expression: '1 / 0' });
    expect(run).toMatchObject({ ok: false, errorCode: 'execution_failed' });
  });

  it('generates JSON Schema for the provider from the Zod schemas', () => {
    const specs = registry.specs();
    expect(specs.map((s) => s.name).sort()).toEqual(['calculator', 'glossary_lookup', 'unit_convert']);
    const calc = specs.find((s) => s.name === 'calculator');
    expect(calc?.inputSchema).toMatchObject({
      type: 'object',
      required: ['expression'],
    });
  });

  it('glossary abstains explicitly on unknown terms', async () => {
    const hit = await registry.run('glossary_lookup', { term: 'audit trail' });
    expect(hit).toMatchObject({ ok: true });
    const miss = await registry.run('glossary_lookup', { term: 'flux capacitor' });
    expect(miss.ok).toBe(true);
    if (miss.ok) expect(miss.result).toMatch(/^NOT FOUND/);
  });

  it('glossary does not answer from the object prototype', async () => {
    // Keys every plain object inherits are terms a prompt can ask for.
    for (const term of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const run = await registry.run('glossary_lookup', { term });
      expect(run.ok).toBe(true);
      if (run.ok) expect(run.result).toMatch(/^NOT FOUND/);
    }
  });
});
