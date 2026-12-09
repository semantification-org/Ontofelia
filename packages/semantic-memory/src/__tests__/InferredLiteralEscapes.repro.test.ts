/**
 * Repro: derived literals must read back exactly as they went in.
 *
 * `ReasonableEngine.materialize()` takes the reasoner's N-Triples output and
 * turns each literal back into a value. If the escape sequences of the
 * N-Triples form (`\"`, `\\`, `\n`) are not decoded, a value such as
 * `say "hi"` comes back as `say \"hi\"`, and storing it escapes the backslash
 * a second time.
 *
 * Each case derives a literal through `n rdfs:subPropertyOf m` with the real
 * native reasoner and asserts the derived object's value and language equal the
 * input exactly. Cases that pass guard the behaviour; a case that fails is
 * marked `it.fails` while the defect exists. No store is needed: the TBox is
 * handed to the engine through a minimal adapter stub.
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

  it.fails('a value with double quotes reads back as written', async () => {
    const o = await derivedObject('say "hi"');
    expect(o).toEqual({ type: 'literal', value: 'say "hi"' });
  });

  it.fails('a value with a backslash and a newline reads back as written', async () => {
    const o = await derivedObject('back\\slash\nnext line');
    expect(o).toEqual({ type: 'literal', value: 'back\\slash\nnext line' });
  });

  it.fails('a value with a carriage return reads back as written', async () => {
    const o = await derivedObject('line one\rline two');
    expect(o).toEqual({ type: 'literal', value: 'line one\rline two' });
  });

  it('guards: a language-tagged value keeps its text and language', async () => {
    const o = await derivedObject({ type: 'literal', value: 'Grüße', language: 'de' });
    expect(o).toEqual({ type: 'literal', value: 'Grüße', language: 'de' });
  });
});
