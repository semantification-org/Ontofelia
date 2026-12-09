/**
 * Regression guard: derived literals must read back exactly as they went in.
 *
 * `ReasonableEngine.materialize()` takes the reasoner's N-Triples output and
 * turns each literal back into a value, decoding the escape sequences of the
 * N-Triples form (`\"`, `\\`, `\n`, `\r`, `\uXXXX`, ...). Without that, a value
 * such as `say "hi"` would come back as `say \"hi\"`, and storing it would
 * escape the backslash a second time.
 *
 * Each case derives a literal through `n rdfs:subPropertyOf m` with the real
 * native reasoner and asserts the derived object's value and language equal the
 * input exactly. No store is needed: the TBox is handed to the engine through a
 * minimal adapter stub.
 */
import { describe, it, expect } from 'vitest';
import type { Triple, TriplestoreAdapter } from '@ontofelia/core';
import { ReasonableEngine } from '../reasoning/ReasonableEngine.js';

const SUB = 'urn:t:n';
const SUPER = 'urn:t:m';
const TBOX = `<${SUB}> <http://www.w3.org/2000/01/rdf-schema#subPropertyOf> <${SUPER}> .\n`;

const stub = {
  async getGraph(graph: string) { return graph === 'urn:shared:ontology' ? TBOX : ''; },
} as unknown as TriplestoreAdapter;

/** Derive the super-property triple for one input literal and return its object. */
async function derivedObject(object: Triple['object']): Promise<Triple['object'] | undefined> {
  const input: Triple = { subject: 'urn:t:a', predicate: SUB, object };
  const derived = await new ReasonableEngine(stub).materialize([input], 'urn:t:g', { strict: true });
  return derived.find(d => d.predicate === SUPER)?.object;
}

describe('derived literals read back exactly', () => {
  it('control: a plain literal is derived with its exact value', async () => {
    expect(await derivedObject('Plain')).toEqual({ type: 'literal', value: 'Plain' });
  });

  it('a value with double quotes reads back as written', async () => {
    const o = await derivedObject('say "hi"');
    expect(o).toEqual({ type: 'literal', value: 'say "hi"' });
  });

  it('a value with a backslash and a newline reads back as written', async () => {
    const o = await derivedObject('back\\slash\nnext line');
    expect(o).toEqual({ type: 'literal', value: 'back\\slash\nnext line' });
  });

  it('a value with a carriage return reads back as written', async () => {
    const o = await derivedObject('line one\rline two');
    expect(o).toEqual({ type: 'literal', value: 'line one\rline two' });
  });

  it('guards: a language-tagged value keeps its text and language', async () => {
    const o = await derivedObject({ type: 'literal', value: 'Grüße', language: 'de' });
    expect(o).toEqual({ type: 'literal', value: 'Grüße', language: 'de' });
  });

  it('an escaped backslash followed by n stays a backslash and an n', async () => {
    const o = await derivedObject('a\\nb');
    expect(o).toEqual({ type: 'literal', value: 'a\\nb' });
    expect((o as { value: string }).value).not.toContain('\n');
  });

  it('a tab reads back as written', async () => {
    expect(await derivedObject('a\tb')).toEqual({ type: 'literal', value: 'a\tb' });
  });

  it('non-ASCII and astral characters round-trip', async () => {
    expect(await derivedObject('caf\u00e9 \u{1F600} end')).toEqual({ type: 'literal', value: 'caf\u00e9 \u{1F600} end' });
  });

  it('a body ending in a backslash reads back as written', async () => {
    expect(await derivedObject('a\\')).toEqual({ type: 'literal', value: 'a\\' });
  });

  it('a language-tagged value with a quote keeps text and language', async () => {
    const v = { type: 'literal' as const, value: 'say "hi"', language: 'en' };
    expect(await derivedObject(v)).toEqual(v);
  });

  it('a typed literal keeps its lexical value', async () => {
    // The typed literal sits in the context graph; the new sameAs fact makes the
    // reasoner copy it onto urn:t:c, so it arrives as `"42"^^<xsd:integer>`.
    const abox = '<urn:t:a> <urn:t:p> "42"^^<http://www.w3.org/2001/XMLSchema#integer> .\n';
    const typedStub = {
      async getGraph(graph: string) { return graph === 'urn:t:g' ? abox : ''; },
    } as unknown as TriplestoreAdapter;
    const input: Triple = {
      subject: 'urn:t:a',
      predicate: 'http://www.w3.org/2002/07/owl#sameAs',
      object: { type: 'uri', value: 'urn:t:c' },
    };
    const derived = await new ReasonableEngine(typedStub).materialize([input], 'urn:t:g', { strict: true });
    const o = derived.find(d => d.subject === 'urn:t:c' && d.predicate === 'urn:t:p')?.object;
    expect(o).toEqual({ type: 'literal', value: '42' });
  });
});
