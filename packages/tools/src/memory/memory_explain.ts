import { ToolDefinition, ToolContext, ToolResult, TriplestoreAdapter, ToolPermission } from '@ontofelia/core';
import { GraphUriResolver, SHARED_GRAPHS, sparqlIri } from '@ontofelia/semantic-memory';

/** Claim/Evidence vocabulary namespace (see knowledge-graph-concept.md §4). */
const CLAIM_NS = 'urn:shared:ontology#';

export class MemoryExplainTool implements ToolDefinition {
  name = 'memory_explain';
  description =
    'Returns claim provenance (source, confidence, timestamp, evidence) for facts involving an entity.';
  category = 'memory' as const;
  permissions: ToolPermission[] = ['memory:read'];

  inputSchema = {
    type: 'object',
    properties: {
      entity: { type: 'string', description: 'Entity name or URI to look up provenance for' }
    },
    required: ['entity']
  };

  private triplestore: TriplestoreAdapter;

  constructor(triplestore: TriplestoreAdapter) {
    this.triplestore = triplestore;
  }

  /** Convert a human name to entity URI */
  private toEntityUri(name: string): string {
    if (name.startsWith('urn:') || name.startsWith('http://') || name.startsWith('https://') || name.startsWith('<')) {
      return name.replace(/^<|>$/g, '');
    }
    return `urn:ontofelia:entity:${name.trim().replace(/\s+/g, '_')}`;
  }

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const data = input as { entity: string };
    const start = Date.now();

    const entityUri = this.toEntityUri(data.entity);
    let entityIri: string;
    let claimsGraphIri: string;
    try {
      entityIri = sparqlIri(entityUri);
      claimsGraphIri = sparqlIri(GraphUriResolver.getClaimsGraph(context.agentId));
    } catch (e) {
      return this.fail(data, start, (e as Error).message);
    }
    // Provenance is modelled as core:Claim objects in the claims graph; the
    // raw source text lives in the evidence graph (linked via hasEvidence).
    // Labels come from the worldview, the acting user's own graph, the shared
    // ontology, the schema graph and the acting user's own schema graph — never
    // from another user's graph.
    // Claims are restricted to those asserted in the worldview or the acting
    // user's own graph (a rejected claim records its graph as targetGraph).
    const factGraphs = [
      GraphUriResolver.getWorldviewGraph(context.agentId),
      ...(context.senderId ? [GraphUriResolver.getUserGraph(context.agentId, context.senderId)] : []),
    ];
    const labelGraphs = [
      ...factGraphs,
      SHARED_GRAPHS.ONTOLOGY,
      ...GraphUriResolver.getReadableSchemaGraphs(context.agentId, context.senderId || undefined),
    ];
    // Every graph IRI is validated (the user graph embeds the sender id).
    let claimGraphValues: string;
    let labelValues: string;
    try {
      claimGraphValues = `VALUES ?ag { ${factGraphs.map((g) => sparqlIri(g)).join(' ')} }`;
      labelValues = `VALUES ?g { ${labelGraphs.map((g) => sparqlIri(g)).join(' ')} }`;
    } catch (e) {
      return this.fail(data, start, (e as Error).message);
    }

    const sparql = `
      PREFIX claim: <${CLAIM_NS}>
      PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
      SELECT ?predicate ?predicateLabel ?object ?status ?confidence ?confidenceLabel
             ?sourceKind ?learnedAt ?sourceSpan ?evidence ?evidenceGraph
             ?supersededAt ?supersededBy ?supersededByObject
      WHERE {
        ${claimGraphValues}
        GRAPH ${claimsGraphIri} {
          ?claim a claim:Claim ;
                 claim:claimSubject   ${entityIri} ;
                 claim:claimPredicate ?predicate ;
                 claim:claimObject    ?object ;
                 claim:status         ?status ;
                 (claim:assertedInGraph|claim:targetGraph) ?ag .
          OPTIONAL { ?claim claim:confidence      ?confidence . }
          OPTIONAL { ?claim claim:confidenceLabel ?confidenceLabel . }
          OPTIONAL { ?claim claim:sourceKind      ?sourceKind . }
          OPTIONAL { ?claim claim:learnedAt       ?learnedAt . }
          OPTIONAL { ?claim claim:sourceSpan      ?sourceSpan . }
          OPTIONAL { ?claim claim:hasEvidence     ?evidence . }
          OPTIONAL { ?claim claim:evidenceGraph   ?evidenceGraph . }
          OPTIONAL { ?claim claim:supersededAt    ?supersededAt . }
          # The replacement is shown only when it lives in a graph the caller
          # may read (?ag is already restricted above).
          OPTIONAL {
            ?claim claim:supersededBy ?supersededBy .
            ?supersededBy claim:claimObject ?supersededByObject ;
                          (claim:assertedInGraph|claim:targetGraph) ?ag .
          }
        }
        OPTIONAL { ${labelValues} GRAPH ?g { ?predicate rdfs:label ?predicateLabel } }
      }
      ORDER BY DESC(?learnedAt)`;

    try {
      const result = await this.triplestore.query(sparql);

      const provenanceEntries = [];
      if (result.type === 'bindings' && result.bindings) {
        for (const b of result.bindings) {
          provenanceEntries.push({
            predicate: b.predicateLabel?.value || b.predicate?.value,
            object: b.object?.value,
            status: b.status?.value,
            confidence: b.confidence?.value,
            confidenceLabel: b.confidenceLabel?.value,
            sourceKind: b.sourceKind?.value,
            learnedAt: b.learnedAt?.value,
            sourceSpan: b.sourceSpan?.value,
            evidence: b.evidence?.value,
            evidenceGraph: b.evidenceGraph?.value,
            supersededAt: b.supersededAt?.value,
            supersededBy: b.supersededBy?.value,
            supersededByObject: b.supersededByObject?.value,
            explanation: b.status?.value === 'superseded'
              ? `superseded${b.supersededByObject ? ` by ${b.supersededByObject.value}` : ''}${b.supersededAt ? ` at ${b.supersededAt.value}` : ''}`
              : undefined
          });
        }
      }

      return {
        success: true,
        output: { entity: entityUri, provenance: provenanceEntries },
        auditEntry: {
          toolName: this.name,
          timestamp: new Date().toISOString(),
          duration: Date.now() - start,
          input: data,
          output: { found: provenanceEntries.length > 0 },
          success: true,
          permissions: [...this.permissions]
        }
      };
    } catch (e: unknown) {
      return {
        success: false,
        output: null,
        error: (e as Error).message,
        auditEntry: {
          toolName: this.name,
          timestamp: new Date().toISOString(),
          duration: Date.now() - start,
          input: data,
          output: null,
          success: false,
          error: (e as Error).message,
          permissions: [...this.permissions]
        }
      };
    }
  }

  private fail(input: unknown, start: number, error: string): ToolResult {
    return {
      success: false,
      output: null,
      error,
      auditEntry: {
        toolName: this.name,
        timestamp: new Date().toISOString(),
        duration: Date.now() - start,
        input,
        output: null,
        success: false,
        error,
        permissions: [...this.permissions]
      }
    };
  }
}
