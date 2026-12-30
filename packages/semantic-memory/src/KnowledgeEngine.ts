import { OWNER_USER_KEY, TriplestoreAdapter, TriplestoreConfig, Triple } from '@ontofelia/core';
import { promises as fs } from 'fs';
import * as path from 'path';
import { ReasonableEngine } from './reasoning/ReasonableEngine.js';
import { InferredStaleTracker, readAsyncThreshold, writeAsyncThreshold, countTriples } from './reasoning/ReasoningGate.js';
import { ClaimProvenanceService, assertValidEvidenceSourceUri } from './provenance/ClaimProvenanceService.js';
import { GraphUriResolver, SHARED_GRAPHS } from './utils/GraphUriResolver.js';
import { GraphRegistry } from './utils/GraphRegistry.js';
import { escapeSparqlStringContent, sparqlIri, sparqlStringLiteral } from './utils/SparqlSyntax.js';
import { sparqlTripleLine } from './utils/TripleSyntax.js';
import { FactInput, FactContext, FactPreview, StoreResult } from './types.js';

const ENTITY_NS = 'urn:ontofelia:entity:';

/** The entity IRI the engine mints from a plain (non-IRI) name. */
export function mintedEntityUri(name: string): string {
  return `${ENTITY_NS}${encodeURIComponent(name.trim().replace(/\s+/g, '_'))}`;
}

/** The canonical entity node of a user (the subject of facts about them), by the id of their user graph. */
export function userEntityUri(userId: string): string {
  return `${ENTITY_NS}user:${encodeURIComponent(userId)}`;
}
const CORE_NS = 'urn:ontofelia:core#';
const COGT_NS = 'urn:shared:ontology#cog/';
const TBOX_GRAPH = 'urn:shared:ontology';
const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';

// Monotonic per-process suffix for reseedSelf's throwaway staging graph, so two
// concurrent re-seeds (e.g. the HTTP endpoint and the /reseed-persona command)
// never share — and thus never DROP — each other's staging graph.
let reseedTmpSeq = 0;

/** Reject a URI that could end or alter an IRIREF token; the message keeps the historical prefix. */
function assertSafeUri(uri: string): void {
  try {
    sparqlIri(uri);
  } catch {
    throw new Error('Invalid URI: contains a character that is not allowed in an IRI reference');
  }
}

/**
 * Render a value that is interpolated as a bare SPARQL integer (LIMIT).
 * Anything that is not a non-negative safe integer is rejected, never coerced
 * into query text.
 */
function sparqlCount(n: number): string {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid integer for SPARQL: ${JSON.stringify(String(n).slice(0, 40))}`);
  }
  return String(n);
}

/**
 * Thrown by {@link KnowledgeEngine.reseedSelf} when the post-apply tripwire
 * detects that the preserved (non-bootstrap-subject) triples changed during
 * the operation. IMPORTANT: the reseed itself HAS been applied when this is
 * thrown — the tripwire runs after the atomic update commits. It signals a
 * concurrent-write anomaly on the self graph, not a failed reseed; callers
 * should report the persona as updated and advise re-running the reseed to
 * verify a stable state.
 */
export class ReseedInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReseedInvariantError';
  }
}

// Standard RDF/RDFS/OWL vocabulary URIs.
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDFS_SUBCLASS_OF = 'http://www.w3.org/2000/01/rdf-schema#subClassOf';
const RDFS_SUBPROPERTY_OF = 'http://www.w3.org/2000/01/rdf-schema#subPropertyOf';
const OWL_SAME_AS = 'http://www.w3.org/2002/07/owl#sameAs';
const OWL_FUNCTIONAL_PROPERTY = 'http://www.w3.org/2002/07/owl#FunctionalProperty';

// Namespaces whose terms are reasoner builtins and must never be minted as
// ad-hoc agent predicates.
const BUILTIN_NAMESPACES = [
  'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  'http://www.w3.org/2000/01/rdf-schema#',
  'http://www.w3.org/2002/07/owl#',
];

// Relational predicates the parser/answer LLM emit as plain strings, mapped to
// canonical RDF/RDFS/OWL vocabulary. Keys are normalized (lowercased, with all
// spaces/underscores/hyphens stripped). Without this funnel, "subClassOf" and
// "type" were minted as urn:ontofelia:core# predicates, so the reasoner never
// saw rdfs:subClassOf / rdf:type edges and could not perform subsumption or
// type propagation — the inferred graph stayed empty for class-hierarchy facts.
const BUILTIN_PREDICATES: Record<string, string> = {
  subclassof: RDFS_SUBCLASS_OF,
  subclass: RDFS_SUBCLASS_OF,
  issubclassof: RDFS_SUBCLASS_OF,
  subtypeof: RDFS_SUBCLASS_OF,
  subtype: RDFS_SUBCLASS_OF,
  kindof: RDFS_SUBCLASS_OF,
  isakindof: RDFS_SUBCLASS_OF,
  issubtypeof: RDFS_SUBCLASS_OF,
  type: RDF_TYPE,
  rdftype: RDF_TYPE,
  isa: RDF_TYPE,
  isan: RDF_TYPE,
  instanceof: RDF_TYPE,
  isinstanceof: RDF_TYPE,
  subpropertyof: RDFS_SUBPROPERTY_OF,
  subproperty: RDFS_SUBPROPERTY_OF,
  issubpropertyof: RDFS_SUBPROPERTY_OF,
  sameas: OWL_SAME_AS,
};

/**
 * Required properties per Named Graph.
 * If any of these are missing, Ontofelia treats it as an information gap
 * and includes an onboarding goal in the system prompt.
 */
const REQUIRED_USER_PROPERTIES: Array<{ predicates: string[]; label: string; question: string }> = [
  { predicates: ['name'], label: 'Name', question: 'What is your name?' },
  { predicates: ['profession', 'occupation', 'job'], label: 'Profession', question: 'What do you do professionally or what are you working on?' },
  { predicates: ['livesin', 'city', 'location'], label: 'Location', question: 'Where do you live?' },
  { predicates: ['interests', 'interest', 'hobby', 'field'], label: 'Interests', question: 'What are your interests or fields of expertise?' },
  // NOTE: "expectations" / "main task" were intentionally removed as onboarding
  // gaps — repeatedly demanding "what do you expect from me / what should my
  // main task be?" came across as pushy. When the user gives a task, just do it.
];

const REQUIRED_IDENTITY_PROPERTIES: Array<{ predicates: string[]; label: string; question: string }> = [];

/** Subject names that denote the current user rather than a named person. */
const USER_ALIASES = new Set(['user', 'me', 'i']);

/**
 * True when `subject` is a user alias ("user", "me", "i"), case-insensitive.
 * The single source of the alias list: the engine's routing and the Vault-LD
 * mapper (which refuses such subjects) both call it.
 */
export function isUserAliasSubject(subject: string): boolean {
  return USER_ALIASES.has((subject || '').trim().toLowerCase());
}

/** One-hop fact about a perceived entity, as returned by {@link KnowledgeEngine.getEntityFacts}. */
export interface EntityFact {
  /** The entity IRI the fact was read for. */
  entity: string;
  /** `out`: the entity is the subject; `in`: it is the object. */
  direction: 'out' | 'in';
  subject: string;
  subjectLabel: string;
  predicate: string;
  predicateLabel: string;
  /** IRI, or the literal value when `objectIsIri` is false. */
  object: string;
  objectLabel: string;
  objectIsIri: boolean;
  /** Graph the triple was read from. */
  graph: string;
  /** `user`: the sender's own graph; `worldview`: the shared worldview graph. */
  scope: 'user' | 'worldview';
  /**
   * Set when a later fact replaced an earlier value for the same
   * subject/predicate in the same graph (belief revision).
   */
  superseded?: { previousObject: string; previousLabel: string; supersededAt?: string };
}

/** Minimal sink for the engine's audit lines; the gateway passes its pino logger. */
export interface EngineLogger {
  info(message: string): void;
  warn(message: string): void;
}

/** Outcome of {@link KnowledgeEngine.catchUpInferredGraphs}. */
export interface CatchUpResult {
  /**
   * `ran`: the inferred graphs were rebuilt. `not-stale`: nothing to do.
   * `busy`: another catch-up of this agent is running. `unavailable`: no
   * in-process reasoner (e.g. Fuseki). `failed`: the rebuild threw; the marker
   * is kept so the next run retries.
   */
  status: 'ran' | 'not-stale' | 'busy' | 'unavailable' | 'failed';
  /** Triples written to the shared inferred graph. */
  shared?: number;
  /** Triples written per user inferred graph. */
  perUser?: Record<string, number>;
  /** True when facts were skipped during the run, so the marker stays set. */
  stillStale?: boolean;
  error?: string;
}

/**
 * Failure counters for one best-effort write/revision path — "best-effort"
 * meaning a caught error there never blocks the surrounding write, but must
 * not vanish silently either (see {@link KnowledgeEngineBestEffortStats}).
 */
export interface PathStats {
  failures: number;
  lastError?: string;
  lastErrorAt?: string;
}

/**
 * Per-path failure counters for the three best-effort catches in
 * KnowledgeEngine: truth maintenance after supersession, on-write reasoning,
 * and owner↔named-person entity resolution. Returned by
 * {@link KnowledgeEngine.getBestEffortStats}.
 */
export interface KnowledgeEngineBestEffortStats {
  truthMaintenance: PathStats;
  reasoning: PathStats;
  entityResolution: PathStats;
  /**
   * How many {@link PendingTruthMaintenance} entries were dropped (oldest
   * first) because the in-memory list hit {@link MAX_PENDING_TRUTH_MAINTENANCE}.
   * A dropped entry's underlying stale-inference repair is still needed — it
   * is simply no longer tracked in-memory, so a rising count signals a
   * persistent truth-maintenance problem that outgrew visibility via
   * {@link KnowledgeEngine.getPendingTruthMaintenance}.
   */
  droppedPendingTruthMaintenance: number;
}

/**
 * A truth-maintenance sweep that failed after a claim was superseded. The
 * base triple is already gone, but any inferences it supported may still be
 * sitting in the inferred graph — this is the open repair, kept in memory so
 * it is at least visible via {@link KnowledgeEngine.getPendingTruthMaintenance}.
 *
 * No retry mechanism and no persistence in this slice: the list lives in
 * memory only and is lost on restart, while the stale inferences it points
 * at stay in the store. The base triple and the claim status are correct
 * either way. Whether to retry or persist this list is a later decision.
 */
export interface PendingTruthMaintenance {
  claimUri: string;
  graph: string;
  subject: string;
  predicate: string;
  failedAt: string;
  error: string;
}

/**
 * Cap on the in-memory {@link PendingTruthMaintenance} list. Without a cap, a
 * persistent truth-maintenance problem (e.g. the reasoner wedged, or a graph
 * permanently unreachable) would grow this list without bound for the
 * lifetime of the process. When full, the OLDEST entry is dropped to make
 * room for the newest — see `droppedPendingTruthMaintenance` on
 * {@link KnowledgeEngineBestEffortStats}.
 */
export const MAX_PENDING_TRUTH_MAINTENANCE = 1000;

export class KnowledgeEngine {
  private reasoner?: ReasonableEngine;
  private logger: EngineLogger = {
    info: (m) => console.info(`[KnowledgeEngine] ${m}`),
    warn: (m) => console.warn(`[KnowledgeEngine] ${m}`),
  };
  private readonly staleTracker: InferredStaleTracker;
  /** Catch-ups in flight, per agent. At most one runs at a time. */
  private readonly catchups = new Map<string, Promise<CatchUpResult>>();
  private claimService: ClaimProvenanceService;
  /** Whitelist of permitted Named Graphs — see GraphRegistry. */
  private readonly graphRegistry: GraphRegistry;

  // Best-effort failure visibility (see KnowledgeEngineBestEffortStats above).
  // These three catches used to swallow their errors; they now log via
  // console.warn AND count here, so a persistent problem on one of these
  // paths is observable without grepping logs.
  private bestEffortStats: KnowledgeEngineBestEffortStats = {
    truthMaintenance: { failures: 0 },
    reasoning: { failures: 0 },
    entityResolution: { failures: 0 },
    droppedPendingTruthMaintenance: 0,
  };
  private pendingTruthMaintenance: PendingTruthMaintenance[] = [];

  constructor(
    private triplestore: TriplestoreAdapter,
    private config?: TriplestoreConfig,
    graphRegistry?: GraphRegistry,
  ) {
    // Only enable if Oxigraph backend is selected, as Fuseki has its own reasoner
    if (this.triplestore.backend === 'oxigraph') {
      this.reasoner = new ReasonableEngine(this.triplestore);
    }
    this.graphRegistry = graphRegistry ?? GraphRegistry.create(['ontofelia']);
    this.claimService = new ClaimProvenanceService(this.triplestore, this.graphRegistry);
    this.staleTracker = new InferredStaleTracker(this.triplestore, (g) => this.assertGraph(g));
  }

  /** Route the engine's audit lines (reasoning gate skips, catch-up runs) to `logger`. */
  setLogger(logger: EngineLogger): void {
    this.logger = logger;
  }

  /**
   * The graph whitelist in effect. Callers that mint graph URIs themselves
   * (e.g. multi-agent provisioning) can register new agents here.
   */
  get registry(): GraphRegistry {
    return this.graphRegistry;
  }

  /**
   * Snapshot of the best-effort failure counters (truth maintenance,
   * on-write reasoning, entity resolution). A deep copy, so callers cannot
   * mutate the engine's own counters.
   */
  getBestEffortStats(): KnowledgeEngineBestEffortStats {
    return {
      truthMaintenance: { ...this.bestEffortStats.truthMaintenance },
      reasoning: { ...this.bestEffortStats.reasoning },
      entityResolution: { ...this.bestEffortStats.entityResolution },
      droppedPendingTruthMaintenance: this.bestEffortStats.droppedPendingTruthMaintenance,
    };
  }

  /**
   * Append a repair to the in-memory pending-truth-maintenance list, capped
   * at {@link MAX_PENDING_TRUTH_MAINTENANCE}. When full, the oldest entry is
   * dropped to make room and the drop is logged and counted (see
   * `droppedPendingTruthMaintenance` on {@link KnowledgeEngineBestEffortStats})
   * — a persistent problem on this path must stay visible even once the list
   * is saturated, rather than silently stop growing.
   */
  private pushPendingTruthMaintenance(entry: PendingTruthMaintenance): void {
    if (this.pendingTruthMaintenance.length >= MAX_PENDING_TRUTH_MAINTENANCE) {
      const dropped = this.pendingTruthMaintenance.shift();
      this.bestEffortStats.droppedPendingTruthMaintenance += 1;
      console.warn(
        `[KnowledgeEngine] pending truth-maintenance list full (${MAX_PENDING_TRUTH_MAINTENANCE}); dropping oldest entry (claim=${dropped?.claimUri}):`,
        'total dropped so far:', this.bestEffortStats.droppedPendingTruthMaintenance,
      );
    }
    this.pendingTruthMaintenance.push(entry);
  }

  /**
   * Open truth-maintenance repairs — supersessions whose stale-inference
   * sweep failed, so the inferred graph may still hold conclusions drawn
   * from a base triple that is no longer there. A copy of the in-memory
   * list; see {@link PendingTruthMaintenance} for why there is no retry or
   * persistence yet.
   */
  getPendingTruthMaintenance(): PendingTruthMaintenance[] {
    return this.pendingTruthMaintenance.map(p => ({ ...p }));
  }

  /**
   * Record one best-effort failure: log it (the package's convention for a
   * swallowed-but-not-silent error, see getBindingBehaviorSection) and bump
   * the counter for `path`.
   */
  private recordBestEffortFailure(
    path: 'truthMaintenance' | 'reasoning' | 'entityResolution',
    prefix: string,
    context: Record<string, string | undefined>,
    error: unknown,
  ): void {
    const message = (error as Error)?.message ?? String(error);
    const now = new Date().toISOString();
    const ctx = Object.entries(context)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    console.warn(`[KnowledgeEngine] ${prefix}${ctx ? ` (${ctx})` : ''}:`, message);
    const stats = this.bestEffortStats[path];
    stats.failures += 1;
    stats.lastError = message;
    stats.lastErrorAt = now;
  }

  /**
   * Validate a graph URI against the whitelist before any write.
   * Throws GraphPolicyError (LLM-readable) when the graph is not registered.
   */
  private assertGraph(graphUri: string): string {
    this.graphRegistry.assertWritable(graphUri);
    return graphUri;
  }

  /**
   * Read-only: the existing nodes a mentioned name denotes for this agent/user.
   * Every entity whose `rdfs:label` equals `name` (case-insensitive) in the
   * graphs the sender may read (worldview + the sender's own user graph, never
   * another user's) is returned, sorted, at most 10. It reports what exists and
   * creates nothing; a name with no label match yields an empty list, never a
   * guessed slug IRI. A name shared by several nodes (e.g. a person and a place)
   * yields all of them: the mention alone does not say which was meant.
   */
  async lookupExistingEntityUris(
    name: string,
    scope: { agentId: string; userId?: string },
  ): Promise<string[]> {
    const needle = this.escapeLiteral(name.trim().toLowerCase());
    if (!needle) return [];
    try {
      const res = await this.triplestore.query(`
        PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
        SELECT DISTINCT ?e WHERE {
          ${this.graphValuesClause(this.knowledgeGraphsFor(scope.agentId, scope.userId), '?g')}
          GRAPH ?g { ?e rdfs:label ?l }
          FILTER(isIRI(?e) && LCASE(STR(?l)) = "${needle}")
        } LIMIT 50
      `);
      if (res.type !== 'bindings' || !res.bindings) return [];
      return res.bindings
        .map((b: Record<string, { value: string }>) => b['e']?.value)
        .filter((u): u is string => !!u)
        .sort()
        .slice(0, 10);
    } catch {
      return [];
    }
  }

  /** Convert a human-readable name to an entity URI */
  private toEntityUri(name: string): string {
    if (name.startsWith('urn:') || name.startsWith('http://') || name.startsWith('https://')) {
      assertSafeUri(name);
      return name;
    }
    return mintedEntityUri(name);
  }

  /**
   * Convert a property name to a camelCase property URI.
   *
   * Two cases the LLM emits, both must funnel to the same URI:
   *   - already camelCase (`hasName`, `worksAt`)   → preserved verbatim
   *   - whitespace or underscore separated         → camelCased
   *     (`has name` / `works_at` → `hasName` / `worksAt`)
   *
   * The old implementation lowercased `parts[0]` unconditionally, so a
   * single-token camelCase input lost its capitals (`hasName` → `hasname`).
   * That spawned ad-hoc predicates disconnected from the TBox and was the
   * main reason the reasoner had almost nothing to do.
   */
  toPropertyUri(name: string): string {
    if (name.startsWith('urn:') || name.startsWith('http://') || name.startsWith('https://')) {
      assertSafeUri(name);
      return name;
    }
    // Funnel relational predicates onto canonical RDF/RDFS/OWL vocabulary so the
    // reasoner can act on subsumption / type / property-hierarchy assertions.
    const builtin = BUILTIN_PREDICATES[name.trim().toLowerCase().replace(/[\s_-]+/g, '')];
    if (builtin) return builtin;
    const trimmed = name.trim();
    const parts = trimmed.split(/[\s_]+/).filter(Boolean);
    let camel: string;
    if (parts.length <= 1) {
      // Single-token input: preserve casing. The leading character is forced
      // lowercase so a Pascal-cased "HasName" still becomes "hasName" — the
      // convention in `urn:shared:ontology` is leading-lowercase camelCase.
      const tok = parts[0] ?? '';
      camel = tok.length === 0 ? '' : tok.charAt(0).toLowerCase() + tok.slice(1);
    } else {
      camel = parts[0].toLowerCase() +
        parts.slice(1)
          .map(p => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
          .join('');
    }
    return `${CORE_NS}${encodeURIComponent(camel)}`;
  }

  /** Map a type name to its OWL class URI */
  private typeToClassUri(type: string): string {
    const uri = `${CORE_NS}${type}`;
    sparqlIri(uri); // the type name is model-supplied text: validate it
    return uri;
  }

  /** Escape a string for use in a SPARQL literal */
  private escapeLiteral(s: string): string {
    return escapeSparqlStringContent(s);
  }

  /**
   * Find an existing entity whose rdfs:label matches `name` case-insensitively,
   * optionally constrained by the target `type`.
   *
   * This prevents "Berlin"/"berlin" or "User"/"user" from becoming separate
   * nodes. But a purely name-based match across ALL graphs silently merged
   * distinct entities that happen to share a name — the person "Paris" and the
   * city "Paris" collapsed into one node. When a `type` is supplied we therefore
   * only reuse a match that is *type-compatible*: it is already an instance of
   * the target class, or it carries no declared type (so there is no conflict).
   *
   * Returns:
   *   - `{ uri }`        — a reusable, type-compatible existing node.
   *   - `{ conflict }`   — a same-label node exists but with a DIFFERENT type;
   *                        the caller must mint a fresh, disambiguated URI
   *                        instead of merging the two.
   *   - `null`           — no label match at all.
   */
  private async findEntityByLabel(
    name: string,
    type?: string,
    graphs: string[] = [TBOX_GRAPH],
  ): Promise<{ uri: string } | { conflict: true } | null> {
    const needle = this.escapeLiteral(name.trim().toLowerCase());
    try {
      const res = await this.triplestore.query(`
        PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
        SELECT ?e ?t WHERE {
          ${this.graphValuesClause(graphs, '?g')}
          GRAPH ?g { ?e rdfs:label ?l }
          OPTIONAL {
            ${this.graphValuesClause(graphs, '?tg')}
            GRAPH ?tg { ?e a ?t }
          }
          FILTER(LCASE(STR(?l)) = "${needle}")
        } LIMIT 50
      `);
      if (res.type !== 'bindings' || !res.bindings || res.bindings.length === 0) {
        return null;
      }

      // Group the (entity, type) rows by entity so each candidate carries the
      // full set of its declared types.
      const candidates = new Map<string, Set<string>>();
      for (const row of res.bindings) {
        const e = row['e'];
        if (!e || e.type !== 'uri') continue;
        if (!candidates.has(e.value)) candidates.set(e.value, new Set());
        const t = row['t'];
        if (t && t.type === 'uri') candidates.get(e.value)!.add(t.value);
      }
      if (candidates.size === 0) return null;

      // No type constraint → keep the original behaviour (reuse first match).
      if (!type) {
        return { uri: candidates.keys().next().value! };
      }

      const classUri = this.typeToClassUri(type);
      // Prefer a match that is already an instance of the target class.
      for (const [uri, types] of candidates) {
        if (types.has(classUri)) return { uri };
      }
      // Next best: an untyped match — reusing it introduces no type conflict.
      for (const [uri, types] of candidates) {
        if (types.size === 0) return { uri };
      }
      // Only differently-typed matches remain: reusing one would merge distinct
      // entities (person "Paris" vs city "Paris"). Signal a conflict instead.
      return { conflict: true };
    } catch (e) {
      console.warn(`[KnowledgeEngine] findEntityByLabel query failed (label=${name}):`, e instanceof Error ? e.message : String(e));
    }
    return null;
  }

  /**
   * Mint a fresh entity URI for `name` that does not collide with an existing,
   * differently-typed entity. The plain slug URI is used when it is free; when
   * it is already taken (by the conflicting entity) a type-derived suffix — and,
   * if necessary, a counter — is appended.
   */
  private async mintDisambiguatedUri(
    name: string,
    type?: string,
    graphs: string[] = [TBOX_GRAPH],
  ): Promise<string> {
    const base = this.toEntityUri(name);
    const valuesG = this.graphValuesClause(graphs, '?g');
    const isTaken = (u: string) =>
      this.triplestore.ask(`ASK { ${valuesG} GRAPH ?g { ${sparqlIri(u)} a ?t } }`);
    if (!(await isTaken(base))) return base;

    const suffix = type ? '_' + encodeURIComponent(type.trim().replace(/\s+/g, '_')) : '';
    let candidate = suffix ? `${base}${suffix}` : `${base}_2`;
    let n = 2;
    while (await isTaken(candidate)) {
      candidate = `${base}${suffix}_${n++}`;
    }
    return candidate;
  }

  /**
   * Read-only half of `resolveEntity`: decide which URI an entity name maps to
   * (canonical pin, type-compatible label match, disambiguated or slug URI)
   * without creating anything. `resolveEntity` and `previewFacts` share it so a
   * preview names the same node a write would.
   */
  private async lookupEntityUri(
    name: string,
    type?: string,
    agentGraph?: string,
    canonicalUri?: string,
    scope?: { agentId: string; userId?: string },
  ): Promise<{ uri: string; lookupGraphs: string[] }> {
    const lookupGraphs = scope
      ? [...this.labelGraphsFor(scope.agentId, scope.userId), GraphUriResolver.getSelfGraph(scope.agentId)]
      : [...new Set([...(agentGraph ? [agentGraph] : []), TBOX_GRAPH])];
    let uri: string;
    if (canonicalUri) {
      uri = canonicalUri;
    } else {
      const match = await this.findEntityByLabel(name, type, lookupGraphs);
      if (match && 'uri' in match) {
        uri = match.uri;
      } else if (match && 'conflict' in match) {
        uri = await this.mintDisambiguatedUri(name, type, lookupGraphs);
      } else {
        uri = this.toEntityUri(name);
      }
    }
    return { uri, lookupGraphs };
  }

  /**
   * Resolve an entity: find existing or create new Individual in the ABox.
   *
   * Resolution order:
   *   1. `canonicalUri` — caller already knows the identity (e.g. the user).
   *   2. label match    — a *type-compatible* entity with the same label
   *      (case-insensitive) already exists; reuse it instead of minting a
   *      duplicate node. A same-label but differently-typed entity is NOT
   *      reused — a disambiguated URI is minted so "Paris (person)" and
   *      "Paris (city)" stay distinct.
   *   3. slug URI       — derive a fresh URI from the name.
   *
   * Lookups (label match, "already exists") only read the graphs the acting
   * agent/user may see: with `scope`, that is the worldview, the user's own
   * graph, the agent's self graph, the shared ontology and the schema graph.
   * Without `scope` (no agent/user context) only the target `agentGraph` and
   * the shared ontology are read — never another user's graph.
   */
  async resolveEntity(
    name: string,
    type?: string,
    agentGraph?: string,
    canonicalUri?: string,
    scope?: { agentId: string; userId?: string },
  ): Promise<{ uri: string; isNew: boolean }> {
    const { uri, lookupGraphs } = await this.lookupEntityUri(name, type, agentGraph, canonicalUri, scope);
    const valuesG = this.graphValuesClause(lookupGraphs, '?g');

    // Check if entity already exists anywhere
    const exists = await this.triplestore.ask(`ASK { ${valuesG} GRAPH ?g { ${sparqlIri(uri)} a ?type } }`);

    if (!exists && type) {
      const classUri = this.typeToClassUri(type);
      const graph = this.assertGraph(agentGraph || TBOX_GRAPH);

      await this.triplestore.update(`
        PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
        INSERT DATA {
          GRAPH ${sparqlIri(graph)} {
            ${sparqlIri(uri)} a ${sparqlIri(classUri)} .
            ${sparqlIri(uri)} rdfs:label ${sparqlStringLiteral(name)} .
          }
        }
      `);
      return { uri, isNew: true };
    }

    return { uri, isNew: false };
  }

  /**
   * Locate an existing property whose `rdfs:label` matches `name`
   * case-insensitively, in either the shared TBox or the agent's local
   * schema graph. Returns the existing URI when one matches, else null.
   *
   * Without this, a single CV could spawn `worksAt` (admin TBox),
   * `worksat` (lowercased ad-hoc) and `works_at` as three separate
   * predicates that the reasoner cannot relate.
   *
   * With `privateUserId` the user's own schema graph is searched FIRST, then
   * the shared sources. A predicate a non-owner registered keeps resolving to
   * that user's IRI even if the owner later registers a label-equal one.
   */
  private async findPropertyByLabel(
    name: string,
    agentId: string,
    privateUserId?: string,
  ): Promise<string | null> {
    if (privateUserId) {
      const own = await this.findPropertyInSchemaGraph(
        name,
        GraphUriResolver.getUserSchemaGraph(agentId, privateUserId),
      );
      if (own) return own;
    }
    const needle = this.escapeLiteral(name.trim().toLowerCase());
    const schemaGraph = GraphUriResolver.getSchemaGraph(agentId);
    const tboxValues = this.graphValuesClause(this.tboxGraphsFor(agentId), '?tg');
    try {
      const res = await this.triplestore.query(`
        PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
        PREFIX rdf:  <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
        PREFIX owl:  <http://www.w3.org/2002/07/owl#>
        SELECT ?p WHERE {
          {
            ${tboxValues}
            GRAPH ?tg {
              ?p rdfs:label ?l .
              { ?p a owl:ObjectProperty } UNION
              { ?p a owl:DatatypeProperty } UNION
              { ?p a rdf:Property }
            }
          } UNION {
            GRAPH ${sparqlIri(schemaGraph)} {
              ?p a rdf:Property ; rdfs:label ?l .
            }
          }
          FILTER(LCASE(STR(?l)) = "${needle}")
        }
        LIMIT 1
      `);
      if (res.type === 'bindings' && res.bindings && res.bindings.length > 0) {
        const p = res.bindings[0]['p'];
        return p && p.type === 'uri' ? p.value : null;
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] findPropertyByLabel query failed (label=${name}):`, e instanceof Error ? e.message : String(e));
    }
    return null;
  }

  /** Label lookup (case-insensitive) in one schema graph. */
  private async findPropertyInSchemaGraph(name: string, schemaGraph: string): Promise<string | null> {
    const needle = this.escapeLiteral(name.trim().toLowerCase());
    try {
      const res = await this.triplestore.query(`
        PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
        PREFIX rdf:  <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
        SELECT ?p WHERE {
          GRAPH ${sparqlIri(schemaGraph)} {
            ?p a rdf:Property ; rdfs:label ?l .
          }
          FILTER(LCASE(STR(?l)) = "${needle}")
        }
        ORDER BY ?p
        LIMIT 1
      `);
      if (res.type === 'bindings' && res.bindings && res.bindings.length > 0) {
        const p = res.bindings[0]['p'];
        return p && p.type === 'uri' ? p.value : null;
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] findPropertyInSchemaGraph query failed (label=${name}):`, e instanceof Error ? e.message : String(e));
    }
    return null;
  }

  /**
   * The user whose private schema graph a fact's predicate lives in: every
   * non-owner. `undefined` for the owner, whose new predicates go to the shared
   * schema graph.
   */
  private privateSchemaUser(context: Pick<FactContext, 'isOwner' | 'userId'>): string | undefined {
    return context.isOwner === true ? undefined : context.userId;
  }

  /**
   * Resolve a property to its URI, registering it if it is new.
   *
   * Resolution order (concept-conformant predicate hygiene):
   *   1. **Label lookup** — an existing property whose `rdfs:label` matches
   *      case-insensitively is reused, whether it lives in the shared TBox
   *      (`urn:shared:ontology`) or in `urn:<agent>:schema`. This funnels
   *      `hasName` / `hasname` / `has name` to one URI.
   *   2. **URI lookup** — the slugged URI is already known to the store.
   *   3. **Register** — otherwise the predicate is freshly minted in
   *      `urn:<agent>:schema`. The shared TBox stays admin-only and is
   *      NEVER mutated here.
   *
   * With `privateUserId` (a non-owner) both lookups also include that user's
   * own schema graph, and a new predicate is registered THERE
   * (`urn:<agent>:schema:user:<userId>`), never in the shared graph: the name
   * of a predicate can be as private as the fact that uses it.
   *
   * Returns `isNew: true` when the predicate was just registered.
   */
  async resolveProperty(
    name: string,
    agentId: string,
    privateUserId?: string,
  ): Promise<{ uri: string; isNew: boolean }> {
    const uri = this.toPropertyUri(name);

    // 0. Builtin RDF/RDFS/OWL terms are understood by the reasoner natively and
    //    must never be re-declared as ad-hoc agent predicates. This check MUST
    //    precede the label lookup: a previous run may have minted an
    //    `urn:ontofelia:core#subClassOf` carrying rdfs:label "subClassOf", and
    //    a label match would otherwise short-circuit back to that broken
    //    predicate, defeating the canonicalization.
    if (BUILTIN_NAMESPACES.some(ns => uri.startsWith(ns))) {
      return { uri, isNew: false };
    }

    // 1. Reuse an existing property when a label match exists.
    const labelMatch = await this.findPropertyByLabel(name, agentId, privateUserId);
    if (labelMatch) return { uri: labelMatch, isNew: false };

    // 2. Known if defined in any graph — shared TBox or any agent schema graph.
    const knownGraphs = this.labelGraphsFor(agentId);
    if (privateUserId) knownGraphs.push(GraphUriResolver.getUserSchemaGraph(agentId, privateUserId));
    const knownG = this.graphValuesClause(knownGraphs, '?g');
    const isKnown = await this.triplestore.ask(`ASK { ${knownG} GRAPH ?g { ${sparqlIri(uri)} a ?type } }`);
    if (isKnown) return { uri, isNew: false };

    // 3. Register the new predicate in the agent-local schema graph, or in the
    //    user's own schema graph for a non-owner.
    const schemaGraph = this.assertGraph(
      privateUserId
        ? GraphUriResolver.getUserSchemaGraph(agentId, privateUserId)
        : GraphUriResolver.getSchemaGraph(agentId),
    );
    await this.triplestore.update(`
      INSERT DATA {
        GRAPH ${sparqlIri(schemaGraph)} {
          ${sparqlIri(uri)} a <http://www.w3.org/1999/02/22-rdf-syntax-ns#Property> .
          ${sparqlIri(uri)} <http://www.w3.org/2000/01/rdf-schema#label> ${sparqlStringLiteral(name)} .
        }
      }
    `);
    return { uri, isNew: true };
  }

  /**
   * List all known entity labels from the agent's knowledge graphs.
   * Used for entity matching (NER) against user messages.
   *
   * Reads the worldview graph (+ the current user's graph when `userId` is
   * given) — not the dead `:abox` graph (#986) — so the entity matcher sees
   * the labels that `storeFact()` actually wrote.
   */
  async listKnownEntities(agentId: string, userId?: string): Promise<string[]> {
    const valuesG = this.graphValuesClause(this.knowledgeGraphsFor(agentId, userId), '?g');
    try {
      const query = `
        PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
        SELECT DISTINCT ?label WHERE {
          ${valuesG}
          GRAPH ?g {
            ?entity rdfs:label ?label .
          }
        }
        LIMIT 500
      `;
      const res = await this.triplestore.query(query);
      if (res?.type === 'bindings' && res.bindings) {
        return res.bindings
          .map((b: Record<string, { value: string }>) => b.label?.value)
          .filter(Boolean) as string[];
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] listKnownEntities query failed (agentId=${agentId}):`, e instanceof Error ? e.message : String(e));
    }
    return [];
  }

  /**
   * The agent's readable long-term knowledge graphs for a given user.
   *
   * These are the graphs `storeFact()` / `resolveTargetGraph()` actually write
   * to — `urn:<agent>:worldview` (shared, general world facts), plus the
   * CURRENT user's graph (`urn:<agent>:user:<userId>`) when a `userId` is
   * known. The legacy `urn:ontofelia:agent:<agent>:abox` graph that the recall
   * functions used to query is NOT written by anything, which is why recall
   * returned nothing in the live runtime (#986).
   *
   * Only the current user's graph is ever included — never all users — so the
   * per-user isolation guarantee (#869) holds.
   *
   * Deliberately EXCLUDED:
   *   - `:self` (identity) — surfaced separately by `getSystemPromptContext()`;
   *     including it here would duplicate the agent's identity into the
   *     "world knowledge" recall.
   *   - The inferred graphs. The shared `:inferred` graph now holds only
   *     worldview derivations and `:inferred:user:<id>` only that user's, so
   *     reading `GraphUriResolver.getReadableInferredGraphs(agent, user)` is
   *     safe, but recall does not surface inferences yet.
   */
  private knowledgeGraphsFor(agentId: string, userId?: string): string[] {
    const graphs = [GraphUriResolver.getWorldviewGraph(agentId)];
    if (userId) graphs.push(GraphUriResolver.getUserGraph(agentId, userId));
    return graphs;
  }

  /**
   * Graphs a lookup (labels, types, property declarations) may read for the
   * given agent/user: the readable knowledge graphs (see `knowledgeGraphsFor`)
   * plus the shared ontology, the agent schema graph and the user's own schema
   * graph, where predicate and class labels live. Never includes another
   * user's graph.
   */
  private labelGraphsFor(agentId: string, userId?: string): string[] {
    return [
      ...this.knowledgeGraphsFor(agentId, userId),
      ...this.tboxGraphsFor(agentId),
      ...GraphUriResolver.getReadableSchemaGraphs(agentId, userId),
    ];
  }

  /**
   * The TBox graphs of an agent: the shared ontology and the agent's approved
   * ontology version (`OntologyManager` keeps the latter in sync).
   */
  private tboxGraphsFor(agentId: string): string[] {
    return [TBOX_GRAPH, GraphUriResolver.getOntologyGraph(agentId)];
  }

  /** Build a SPARQL `VALUES ?var { <g1> <g2> … }` clause over graph URIs. */
  private graphValuesClause(graphs: string[], varName = '?g'): string {
    return `VALUES ${varName} { ${graphs.map((g) => sparqlIri(g)).join(' ')} }`;
  }

  /**
   * Get human-readable facts about specified entities (max `limit`).
   * Returns a formatted string ready for system prompt injection.
   *
   * Reads across the agent's real knowledge graphs (see `knowledgeGraphsFor`),
   * not the dead `:abox` graph. Labels are resolved in the knowledge
   * graphs plus the shared ontology and the schema graph (see `labelGraphsFor`)
   * because predicate labels live in the schema/TBox graph while entity labels
   * live in the fact graph — and the embedded Oxigraph store has an empty
   * default graph, so an un-scoped label join matches nothing. Another user's
   * graph is never consulted for labels.
   */
  async getFactsAbout(entities: string[], agentId: string, limit = 20, userId?: string): Promise<string> {
    const valuesG = this.graphValuesClause(this.knowledgeGraphsFor(agentId, userId), '?g');
    const labelGraphs = this.labelGraphsFor(agentId, userId);
    const plg = this.graphValuesClause(labelGraphs, '?plg');
    const olg = this.graphValuesClause(labelGraphs, '?olg');
    const facts: string[] = [];

    for (const entity of entities) {
      if (facts.length >= limit) break;
      const entityUri = this.toEntityUri(entity);

      try {
        const query = `
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          SELECT ?pred ?predLabel ?other ?otherLabel ?direction WHERE {
            ${valuesG}
            {
              GRAPH ?g { ${sparqlIri(entityUri)} ?pred ?other . }
              BIND("out" AS ?direction)
              FILTER(?pred != <http://www.w3.org/1999/02/22-rdf-syntax-ns#type>)
              FILTER(?pred != <http://www.w3.org/2000/01/rdf-schema#label>)
            } UNION {
              GRAPH ?g { ?other ?pred ${sparqlIri(entityUri)} . }
              BIND("in" AS ?direction)
              FILTER(?pred != <http://www.w3.org/1999/02/22-rdf-syntax-ns#type>)
            }
            OPTIONAL { ${plg} GRAPH ?plg { ?pred rdfs:label ?predLabel } }
            OPTIONAL { ${olg} GRAPH ?olg { ?other rdfs:label ?otherLabel } }
          }
          LIMIT ${sparqlCount(limit - facts.length)}
        `;
        const res = await this.triplestore.query(query);
        if (res?.type === 'bindings' && res.bindings) {
          for (const b of res.bindings) {
            const pred = b.predLabel?.value || this.uriToLabel(b.pred?.value || '?');
            const other = b.otherLabel?.value
              || (b.other?.type === 'literal' ? b.other.value : this.uriToLabel(b.other?.value || '?'));
            const dir = b.direction?.value;
            if (dir === 'out') {
              facts.push(`- ${entity} ${pred} ${other}`);
            } else {
              facts.push(`- ${other} ${pred} ${entity}`);
            }
          }
        }
      } catch (e) {
        console.warn(`[KnowledgeEngine] getFactsAbout query failed (agentId=${agentId}, entity=${entity}):`, e instanceof Error ? e.message : String(e));
      }
    }

    if (facts.length === 0) return '';
    return facts.join('\n');
  }

  /**
   * Structured one-hop facts about the given entity IRIs, for cognitive recall
   * (Comprehension, doc 03 phase 2). Read-only. It reads exactly the graphs the
   * other recall reads use (see `knowledgeGraphsFor`): the worldview and the
   * given user's own graph, never another user's. Each fact says which of the
   * two it came from (`scope`), so the caller can rank the user's own fact above
   * the shared worldview one.
   *
   * Facts are the triples that have the entity as subject (`out`, minus
   * rdf:type and rdfs:label) or as object (`in`). For an `out` fact whose
   * subject/predicate was superseded in the same graph (a conflict of type
   * "supersession" whose superseded claim was asserted in a graph the user may
   * read), `superseded` names the value it replaced and when, so a later phase
   * can say "this changed". Supersessions asserted in a graph the user may not
   * read are never looked at.
   *
   * Entity IRIs that are not safe IRIs are skipped; at most `maxEntities` are
   * read and at most `limitPerEntity` facts are returned per entity (user facts
   * first, then by predicate and object, so the choice is deterministic).
   */
  async getEntityFacts(
    entityIris: string[],
    scope: { agentId: string; userId?: string },
    opts: { limitPerEntity?: number; maxEntities?: number } = {},
  ): Promise<EntityFact[]> {
    const limitPerEntity = opts.limitPerEntity ?? 8;
    const maxEntities = opts.maxEntities ?? 5;
    const entities: string[] = [];
    for (const e of entityIris) {
      if (entities.length >= maxEntities) break;
      try {
        sparqlIri(e);
      } catch {
        continue;
      }
      if (!entities.includes(e)) entities.push(e);
    }
    if (entities.length === 0) return [];

    const userGraph = scope.userId ? GraphUriResolver.getUserGraph(scope.agentId, scope.userId) : undefined;
    const graphs = this.knowledgeGraphsFor(scope.agentId, scope.userId);
    const valuesG = this.graphValuesClause(graphs, '?g');
    const labelGraphs = this.labelGraphsFor(scope.agentId, scope.userId);
    const plg = this.graphValuesClause(labelGraphs, '?plg');
    const olg = this.graphValuesClause(labelGraphs, '?olg');
    const elg = this.graphValuesClause(labelGraphs, '?elg');
    const out: EntityFact[] = [];

    for (const entity of entities) {
      const e = sparqlIri(entity);
      let rows: Array<Record<string, { value: string; type?: string }>> = [];
      try {
        const res = await this.triplestore.query(`
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          SELECT ?g ?pred ?predLabel ?other ?otherLabel ?direction ?entityLabel WHERE {
            ${valuesG}
            {
              GRAPH ?g { ${e} ?pred ?other . }
              BIND("out" AS ?direction)
              FILTER(?pred != <http://www.w3.org/1999/02/22-rdf-syntax-ns#type>)
              FILTER(?pred != <http://www.w3.org/2000/01/rdf-schema#label>)
            } UNION {
              GRAPH ?g { ?other ?pred ${e} . }
              BIND("in" AS ?direction)
              FILTER(?pred != <http://www.w3.org/1999/02/22-rdf-syntax-ns#type>)
            }
            OPTIONAL { ${plg} GRAPH ?plg { ?pred rdfs:label ?predLabel } }
            OPTIONAL { ${olg} GRAPH ?olg { ?other rdfs:label ?otherLabel } }
            OPTIONAL { ${elg} GRAPH ?elg { ${e} rdfs:label ?entityLabel } }
          }
          LIMIT 400
        `);
        if (res?.type === 'bindings' && res.bindings) rows = res.bindings as typeof rows;
      } catch {
        continue; // skip the entity on a read error, as the other recall reads do
      }
      const seen = new Set<string>();
      const facts: EntityFact[] = [];
      for (const b of rows) {
        const graph = b['g']?.value;
        const pred = b['pred']?.value;
        const other = b['other'];
        const direction = b['direction']?.value;
        if (!graph || !pred || !other || (direction !== 'out' && direction !== 'in')) continue;
        if (graph !== userGraph && graph !== GraphUriResolver.getWorldviewGraph(scope.agentId)) continue;
        const otherIsIri = other.type === 'uri';
        const key = `${graph}\u0000${direction}\u0000${pred}\u0000${other.value}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const entityLabel = b['entityLabel']?.value || this.uriToLabel(entity);
        const predLabel = b['predLabel']?.value || this.uriToLabel(pred);
        const otherLabel = b['otherLabel']?.value || (otherIsIri ? this.uriToLabel(other.value) : other.value);
        facts.push({
          entity,
          direction,
          subject: direction === 'out' ? entity : other.value,
          subjectLabel: direction === 'out' ? entityLabel : otherLabel,
          predicate: pred,
          predicateLabel: predLabel,
          object: direction === 'out' ? other.value : entity,
          objectLabel: direction === 'out' ? otherLabel : entityLabel,
          objectIsIri: direction === 'out' ? otherIsIri : true,
          graph,
          scope: graph === userGraph ? 'user' : 'worldview',
        });
      }
      facts.sort(
        (a, b) =>
          (a.scope === b.scope ? 0 : a.scope === 'user' ? -1 : 1) ||
          (a.predicateLabel < b.predicateLabel ? -1 : a.predicateLabel > b.predicateLabel ? 1 : 0) ||
          (a.object < b.object ? -1 : a.object > b.object ? 1 : 0) ||
          (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0),
      );
      out.push(...facts.slice(0, limitPerEntity));
    }

    await this.attachSupersessions(out, scope.agentId, graphs, labelGraphs);
    return out;
  }

  /**
   * Mark the `out` facts whose subject/predicate was superseded in the same
   * graph (see {@link getEntityFacts}). Reads the conflicts graph joined to the
   * claims graph, restricted to claims asserted in `readableGraphs`.
   */
  private async attachSupersessions(
    facts: EntityFact[],
    agentId: string,
    readableGraphs: string[],
    labelGraphs: string[],
  ): Promise<void> {
    const subjects = [...new Set(facts.filter((f) => f.direction === 'out').map((f) => f.subject))];
    if (subjects.length === 0) return;
    let rows: Array<Record<string, { value: string; type?: string }>> = [];
    try {
      const res = await this.triplestore.query(`
        PREFIX core: <urn:shared:ontology#>
        SELECT ?s ?p ?o ?oLabel ?g ?at WHERE {
          GRAPH ${sparqlIri(GraphUriResolver.getConflictsGraph(agentId))} {
            ?c core:conflictType "supersession" ;
               core:supersededClaim ?claim .
          }
          GRAPH ${sparqlIri(GraphUriResolver.getClaimsGraph(agentId))} {
            ?claim core:claimSubject ?s ;
                   core:claimPredicate ?p ;
                   core:claimObject ?o ;
                   core:assertedInGraph ?g .
            OPTIONAL { ?claim core:supersededAt ?at }
          }
          VALUES ?s { ${subjects.map((s) => sparqlIri(s)).join(' ')} }
          ${this.graphValuesClause(readableGraphs, '?g')}
          OPTIONAL {
            ${this.graphValuesClause(labelGraphs, '?olg')}
            GRAPH ?olg { ?o <http://www.w3.org/2000/01/rdf-schema#label> ?oLabel }
          }
        }
      `);
      if (res?.type === 'bindings' && res.bindings) rows = res.bindings as typeof rows;
    } catch {
      return; // no conflict information; the facts stay unflagged
    }
    for (const f of facts) {
      if (f.direction !== 'out') continue;
      let best: { value: string; label: string; at: string } | undefined;
      for (const r of rows) {
        if (r['s']?.value !== f.subject || r['p']?.value !== f.predicate || r['g']?.value !== f.graph) continue;
        const old = r['o']?.value;
        if (old === undefined || old === f.object) continue; // not a change of value
        const at = r['at']?.value ?? '';
        if (!best || at > best.at) {
          best = { value: old, label: r['oLabel']?.value || this.uriToLabel(old), at };
        }
      }
      if (best) {
        f.superseded = {
          previousObject: best.value,
          previousLabel: best.label,
          ...(best.at ? { supersededAt: best.at } : {}),
        };
      }
    }
  }

  /**
   * Load the most recent facts from the agent's knowledge graphs regardless of
   * entity. This gives the agent persistent memory across all sessions.
   *
   * Reads the worldview graph (+ the current user's graph when `userId` is
   * given) — not the dead `:abox` graph. Labels are resolved in those
   * graphs plus the shared ontology and schema graph (never another user's).
   */
  async getRecentFacts(agentId: string, limit = 30, userId?: string): Promise<string> {
    const valuesG = this.graphValuesClause(this.knowledgeGraphsFor(agentId, userId), '?g');
    const labelGraphs = this.labelGraphsFor(agentId, userId);
    const slg = this.graphValuesClause(labelGraphs, '?slg');
    const plg = this.graphValuesClause(labelGraphs, '?plg');
    const olg = this.graphValuesClause(labelGraphs, '?olg');

    try {
      const query = `
        PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
        PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
        PREFIX owl: <http://www.w3.org/2002/07/owl#>

        SELECT ?s ?sLabel ?p ?pLabel ?o ?oLabel WHERE {
          ${valuesG}
          GRAPH ?g { ?s ?p ?o . }
          OPTIONAL { ${slg} GRAPH ?slg { ?s rdfs:label ?sLabel } }
          OPTIONAL { ${plg} GRAPH ?plg { ?p rdfs:label ?pLabel } }
          OPTIONAL { ${olg} GRAPH ?olg { ?o rdfs:label ?oLabel } }
          FILTER(?p != rdf:type)
          FILTER(?p != rdfs:label)
          FILTER(?p != rdfs:domain)
          FILTER(?p != rdfs:range)
          FILTER(?p != owl:sameAs)
        }
        LIMIT ${sparqlCount(limit)}
      `;

      const res = await this.triplestore.query(query);
      if (res?.type === 'bindings' && res.bindings && res.bindings.length > 0) {
        const facts = res.bindings.map((b: Record<string, { value: string }>) => {
          const s = b.sLabel?.value || this.uriToLabel(b.s?.value || '?');
          const p = b.pLabel?.value || this.uriToLabel(b.p?.value || '?');
          const o = b.oLabel?.value || b.o?.value || '?';
          return `- ${s} → ${p} → ${o}`;
        });
        // Deduplicate
        return [...new Set(facts)].join('\n');
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] getRecentFacts query failed (agentId=${agentId}):`, e instanceof Error ? e.message : String(e));
    }
    return '';
  }

  /** Extract a human-readable label from a URI (e.g. urn:ontofelia:core#livesIn → lives in) */
  private uriToLabel(uri: string): string {
    const fragment = uri.includes('#') ? uri.split('#').pop()! : uri.split('/').pop()!;
    // camelCase → spaces: "livesIn" → "lives In" → "lives in"
    return fragment.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  }

  /**
   * The three terms {@link isDuplicate} compares: the canonical subject (user
   * node, agent entity or slug, see canonicalSubjectUri), the predicate resolved
   * like `resolveProperty` does, and the object as a rendered RDF term.
   */
  private async duplicateTerms(
    fact: FactInput,
    agentId: string,
    context?: FactContext,
  ): Promise<{ subjectUri: string; predicateUri: string; objectClause: string }> {
    const isLiteral = fact.objectType === 'literal' || !fact.objectType;
    if (context) {
      // With a context the check names exactly the terms a first write would
      // (user node, agent entity, label match or slug; resolved predicate and
      // object), so it targets the node storeFact() actually writes to.
      const terms = await this.lookupFactTerms(fact, context);
      return {
        subjectUri: terms.subjectUri,
        predicateUri: terms.predicateUri,
        objectClause: isLiteral ? sparqlStringLiteral(fact.object) : sparqlIri(terms.objectUri),
      };
    }
    const subjectUri = this.toEntityUri(fact.subject);
    const predicateUri =
      (await this.findPropertyByLabel(fact.predicate, agentId, context ? this.privateSchemaUser(context) : undefined)) ??
      this.toPropertyUri(fact.predicate);
    const objectClause = isLiteral
      ? sparqlStringLiteral(fact.object)
      : sparqlIri(this.toEntityUri(fact.object));
    return { subjectUri, predicateUri, objectClause };
  }

  /**
   * Check if a fact (subject-predicate-object triple) already exists in the ABox.
   *
   * The predicate URI is resolved via the same label-lookup path as
   * `resolveProperty` so the duplicate check targets the canonical URI a
   * subsequent write would use — not a fresh, lowercased ad-hoc URI.
   */
  async isDuplicate(fact: FactInput, agentId: string, context?: FactContext): Promise<boolean> {
    const { subjectUri, predicateUri, objectClause } = await this.duplicateTerms(fact, agentId, context);

    try {
      // Check the graph the fact would actually be written to; if no context
      // is available, fall back to a match in the agent worldview.
      if (context) {
        const targetGraph = this.resolveTargetGraph(fact, context);
        return await this.triplestore.ask(
          `ASK { GRAPH ${sparqlIri(targetGraph)} { ${sparqlIri(subjectUri)} ${sparqlIri(predicateUri)} ${objectClause} } }`
        );
      }
      // No user is known here, so only the worldview is searched — never the
      // private graph of any user.
      const valuesG = this.graphValuesClause(this.knowledgeGraphsFor(agentId), '?g');
      return await this.triplestore.ask(
        `ASK { ${valuesG} GRAPH ?g { ${sparqlIri(subjectUri)} ${sparqlIri(predicateUri)} ${objectClause} } }`
      );
    } catch (e) {
      console.warn(`[KnowledgeEngine] isDuplicate check failed (agentId=${agentId}, subject=${subjectUri}):`, e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  /**
   * Subject names that always denote the agent itself, regardless of NER type.
   *
   * NOTE: `'me'` was deliberately removed (#1035). In a USER message "me" always
   * denotes the speaker (the user), never the agent — keeping it here let an
   * agent-subject mis-resolution capture first-person user facts. `'me'` now
   * lives ONLY in USER_ALIASES.
   */
  private static readonly SELF_ALIASES = new Set(['ontofelia', 'self']);


  /**
   * Normalized predicates that flag a user-stated agent fact as an
   * EXPECTATION / REQUEST ("you should help me…", `isRequestedToHelpWith`)
   * rather than a DESCRIPTIVE / identity statement about the agent.
   *
   * This set is the discrimination mechanism for #1035: a user-stated fact
   * whose subject is the agent is re-anchored onto the user node ONLY when its
   * predicate is one of these. Everything else (name, description, label,
   * behavior, capability, "is", …) is descriptive and stays on the agent
   * entity. The default for an agent-subject fact is therefore *descriptive*;
   * re-anchoring is the narrow exception.
   *
   * IMPORTANT (#1035 H1): matching is EXACT against the normalized predicate
   * (lowercased, non-alphanumerics stripped), NOT a substring/`includes` test.
   * Bare-root substring matching ("requested"/"expected") wrongly captured
   * descriptive predicates that merely *contain* those roots — e.g.
   * `expectedBehavior`, `hasRequestedFeature`, `expectedResponseTime`,
   * `unexpectedBehavior` — and re-anchored them onto the owner (AC#3 regression).
   * The only must-pass request predicate is `isRequestedToHelpWith`; the entries
   * below are genuine whole-token request predicates, none of which is merely a
   * descriptive predicate containing "expected"/"requested".
   */
  private static readonly EXPECTATION_PREDICATES = new Set([
    'isrequestedtohelpwith',
    'requestedtohelpwith',
    'requestedhelp',
    'helprequest',
    'helprequested',
    'isaskedto',
    'isaskedtohelpwith',
    'askedtohelpwith',
    'shouldhelpwith',
    'wantshelpwith',
    'userexpectation',
    'userrequest',
  ]);

  /**
   * True when a predicate denotes a user expectation/request directed at the
   * agent (the re-anchor case). Matching is EXACT against the normalized
   * predicate (lowercased, non-alphanumerics stripped) so "isRequestedToHelpWith",
   * "is_requested_to_help_with" and "Is Requested To Help With" all collapse to
   * the single canonical token `isrequestedtohelpwith` and match, while
   * descriptive predicates that merely contain a request root (`expectedBehavior`,
   * `hasRequestedFeature`, `expectedResponseTime`) do NOT match. (#1035 H1)
   */
  private isExpectationPredicate(predicate: string): boolean {
    const norm = (predicate || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!norm) return false;
    return KnowledgeEngine.EXPECTATION_PREDICATES.has(norm);
  }

  /**
   * The canonical entity URI for a given user. All references to the user —
   * "User", "user", "I", and the user's actual name — must resolve to this
   * one node so their facts do not scatter across duplicate entities.
   */
  private userEntityUri(userId: string): string {
    return userEntityUri(userId);
  }

  /**
   * The agent's human-readable DISPLAY name, derived from its id. SINGLE SOURCE
   * OF TRUTH (#1035 M2) for the agent's name — `agentEntityUri`, `denotesAgent`
   * and any future agent-name logic must go through here so they cannot drift.
   *
   * INVARIANT: `agentId` is the lowercased display name of the agent (the live
   * agent is `ontofelia` → display `Ontofelia`). The display name is therefore
   * the id with its leading character capitalized, matching the spec's
   * `urn:ontofelia:entity:Ontofelia` and the parser's emitted subject
   * `Ontofelia`. If a future agentId ever violates this invariant (multi-word,
   * non-leading-cap), this is the one place to extend (e.g. a config/self.ttl
   * label lookup); the worst case today is a duplicate agent-entity node, never
   * an owner collapse.
   */
  private agentDisplayName(agentId: string): string {
    return agentId.charAt(0).toUpperCase() + agentId.slice(1);
  }

  /**
   * The canonical entity URI for the AGENT itself (e.g.
   * `urn:ontofelia:entity:Ontofelia`). Descriptive / identity facts the user
   * states about the agent ("Du bist Ontofelia", "Du sagst dauernd du") are
   * pinned here so the agent's self-facts share one node and can NEVER collapse
   * onto the owner. Derived from the agentId (not the owner). (#1035)
   */
  private agentEntityUri(agentId: string): string {
    return `${ENTITY_NS}${encodeURIComponent(this.agentDisplayName(agentId))}`;
  }

  /**
   * Normalize a name to a comparison key: lowercase, non-alphanumerics stripped.
   * Shared by the agent-identity tests so "Ontofelia", "ontofelia",
   * "Onto Felia" and "onto-felia" all collapse to `ontofelia`.
   */
  private static normalizeName(name: string): string {
    return (name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  /**
   * True when `name` denotes THIS agent. ONE shared identity test (#1035 M1)
   * reused by BOTH the subject-side `isAboutAgent` and the object-side G1
   * sameAs guard, so the two can never drift onto different spellings.
   *
   * It normalizes the candidate (lowercase, strip non-alphanumerics) and
   * compares against the agent's display name plus the SELF_ALIASES set. This
   * catches alternate display spellings — e.g. the parser-slugged object
   * "Onto Felia" → `ontofelia` → blocked — that a raw slug-equality check on
   * `agentEntityUri` would miss.
   */
  private denotesAgent(name: string, agentId: string): boolean {
    const norm = KnowledgeEngine.normalizeName(name);
    if (!norm) return false;
    if (norm === KnowledgeEngine.normalizeName(this.agentDisplayName(agentId))) return true;
    for (const alias of KnowledgeEngine.SELF_ALIASES) {
      if (norm === KnowledgeEngine.normalizeName(alias)) return true;
    }
    return false;
  }

  /**
   * If a fact's subject denotes the current user, return the canonical user
   * URI. Otherwise null, so general entity resolution applies.
   *
   * Strict rule: only an explicit user alias ("User", "I", "me") collapses to
   * the user node. We must NEVER pull third-party people (Anna, Tom, …) onto
   * the user node just because they are typed as Person — that conflation
   * scatters Anna's facts onto Alice and was the root cause of the
   * "I am a doctor in Hamburg" hallucinations.
   *
   * Expectations the user voices about the agent ("you should help me…",
   * predicate `isRequestedToHelpWith`) are grammatically about the agent but
   * semantically about what the user wants from the agent. Re-anchor ONLY those
   * onto the user node so they land in the per-user graph instead of bouncing
   * off the write-protected self graph.
   *
   * A DESCRIPTIVE / identity fact about the agent ("Du bist Ontofelia", "Du
   * sagst die ganze Zeit du") is NOT re-anchored — it returns null here so the
   * subject stays the agent entity (storeFact pins it via agentEntityUri).
   * The split is decided by `isExpectationPredicate`; default = descriptive.
   * (#1035)
   */
  private canonicalUserUri(name: string, fact: FactInput, context: FactContext): string | null {
    if (!context.userId) return null;
    const lc = (name || '').trim().toLowerCase();
    if (isUserAliasSubject(lc)) {
      return this.userEntityUri(context.userId);
    }
    const fromUser = fact.sourceKind === 'user' || context.isOwner;
    if (fromUser && this.isAboutAgent(fact, context.agentId) && this.isExpectationPredicate(fact.predicate)) {
      return this.userEntityUri(context.userId);
    }
    return null;
  }

  /**
   * SINGLE SOURCE OF TRUTH for the canonical subject pin of a stored fact
   * (#1035 M3): user-alias / re-anchored-expectation → canonical user node;
   * otherwise a descriptive/identity fact about the agent → canonical agent
   * entity; otherwise `undefined` to let `resolveEntity` apply its label-match /
   * slug resolution (so third-party subjects like "Anna" still reuse an existing
   * labelled node instead of always minting a fresh slug).
   *
   * Both the write path (`storeFact`) and the dedup path (`isDuplicate`) call
   * this so the duplicate key matches the write key — previously `isDuplicate`
   * ignored the agent-canonicalization and could under-match a `self`-alias
   * subject.
   */
  private canonicalSubjectUri(fact: FactInput, context: FactContext): string | undefined {
    const userCanonical = this.canonicalUserUri(fact.subject, fact, context);
    if (userCanonical) return userCanonical;
    if (this.isAboutAgent(fact, context.agentId)) {
      return this.agentEntityUri(context.agentId);
    }
    return undefined;
  }

  /**
   * The reasoning gate. True when the synchronous materialisation of a fact
   * stored in `targetGraph` must be skipped: the owner set
   * `reasoning/asyncThreshold` and the graphs the reasoner would read hold more
   * triples than that (or a catch-up is rebuilding the inferred graphs right
   * now, which a concurrent materialisation would race). The skip is logged
   * and the stale marker is durable before this returns true; if it cannot be
   * written the answer is false and the fact is materialised as usual.
   * With no setting this is a single cheap read and always false.
   */
  private async shouldDeferMaterialization(agentId: string, targetGraph: string): Promise<boolean> {
    const threshold = await readAsyncThreshold(this.triplestore, agentId);
    const running = this.catchups.has(agentId);
    if (threshold === 0 && !running) return false;
    const aboxGraphs = GraphUriResolver.getInferenceScope(agentId, targetGraph).aboxGraphs;
    let size: number | undefined;
    if (!running) {
      size = await countTriples(this.triplestore, aboxGraphs);
      if (size === undefined || size <= threshold) return false;
    }
    if (!(await this.staleTracker.markStale(agentId))) return false;
    this.logger.info(
      `reasoning gate: skipped synchronous materialization (agent=${agentId} graph=${targetGraph} `
      + (running ? 'reason=catch-up-running' : `abox-triples=${size} threshold=${threshold}`)
      + '); inferred graphs are stale until the catch-up runs',
    );
    return true;
  }

  /**
   * Turn the reasoning gate on (a positive ABox triple count) or off (`null`).
   * Takes effect on the next stored fact, no restart.
   */
  async setAsyncThreshold(agentId: string, threshold: number | null): Promise<void> {
    await writeAsyncThreshold(this.triplestore, (g) => this.assertGraph(g), agentId, threshold);
  }

  /** The gate as configured and the state of the inferred graphs. */
  async reasoningGateStatus(agentId: string): Promise<{
    asyncThreshold: number;
    staleSince: string | null;
    catchUpRunning: boolean;
  }> {
    return {
      asyncThreshold: await readAsyncThreshold(this.triplestore, agentId),
      staleSince: (await this.staleTracker.staleSince(agentId)) ?? null,
      catchUpRunning: this.catchups.has(agentId),
    };
  }

  /** Since when the inferred graphs may lag behind the facts; `undefined` when they are current. */
  async inferredStaleSince(agentId: string): Promise<string | undefined> {
    return this.staleTracker.staleSince(agentId);
  }

  /**
   * Catch-up for skipped materialisations: when the stale marker is set (or
   * `force` is true), rebuild every inferred graph of the agent from its facts
   * with {@link rebuildInferredGraphs}, then clear the marker, unless a fact
   * was skipped while the rebuild ran (the marker stays and the next run
   * covers it). Never runs concurrently with itself for one agent.
   */
  async catchUpInferredGraphs(agentId: string, opts: { force?: boolean } = {}): Promise<CatchUpResult> {
    if (!this.reasoner) return { status: 'unavailable' };
    if (this.catchups.has(agentId)) return { status: 'busy' };
    const run = this.runCatchUp(agentId, opts.force === true);
    this.catchups.set(agentId, run);
    try {
      return await run;
    } finally {
      this.catchups.delete(agentId);
    }
  }

  private async runCatchUp(agentId: string, force: boolean): Promise<CatchUpResult> {
    try {
      const since = await this.staleTracker.staleSince(agentId);
      if (since === undefined && !force) return { status: 'not-stale' };
      const epoch = this.staleTracker.epoch(agentId);
      const started = Date.now();
      const { shared, perUser } = await this.rebuildInferredGraphs(agentId);
      const cleared = await this.staleTracker.clearIfUnchanged(agentId, epoch);
      this.logger.info(
        `reasoning catch-up: rebuilt inferred graphs (agent=${agentId} shared=${shared} `
        + `users=${Object.keys(perUser).length} ms=${Date.now() - started}`
        + `${since ? ` stale-since=${since}` : ''}${cleared ? '' : ' still-stale=true'})`,
      );
      return { status: 'ran', shared, perUser, stillStale: !cleared };
    } catch (e) {
      const error = (e as Error).message;
      this.logger.warn(`reasoning catch-up failed (agent=${agentId}): ${error}; inferred graphs stay marked stale`);
      return { status: 'failed', error };
    }
  }

  /**
   * Recompute the inferred graph that belongs to `sourceGraph` (the worldview
   * or one user's graph) from scratch: reason over its current triples (plus
   * the worldview for a user graph) and replace that inferred graph with the
   * result. The result is computed BEFORE the old graph is cleared, and a
   * reasoner failure throws without touching anything.
   *
   * Used after a retraction (stale derivations must not survive) and by
   * `rebuildInferredGraphs`. Returns the number of derived triples written.
   */
  async rebuildInferredGraphFor(agentId: string, sourceGraph: string): Promise<number> {
    if (!this.reasoner) return 0;
    const scope = GraphUriResolver.getInferenceScope(agentId, sourceGraph);
    const inferredGraph = this.assertGraph(scope.inferredGraph);
    const own = await this.readGraphTriples(sourceGraph);
    // Everything in the scope but the source graph itself is context; the
    // source graph's triples play the role of "the new facts".
    const context = scope.aboxGraphs.filter(g => g !== sourceGraph);
    const derived = (await this.reasoner.materialize(own, context, { strict: true }))
      .filter(t => !KnowledgeEngine.isReasonerBuiltin(t));
    await this.triplestore.update(`CLEAR SILENT GRAPH ${sparqlIri(inferredGraph)}`);
    if (derived.length > 0) await this.triplestore.insertTriples(inferredGraph, derived);
    return derived.length;
  }

  /**
   * One-shot repair for deployments whose shared inferred graph mixes
   * derivations from every user's private graph: clear the shared graph and
   * every per-user inferred graph, then recompute the shared one from the
   * worldview and each user's own from worldview + that user's graph.
   * Never runs automatically.
   */
  async rebuildInferredGraphs(agentId: string): Promise<{ shared: number; perUser: Record<string, number> }> {
    const userPrefix = `urn:${agentId}:user:`;
    const res = await this.triplestore.query(
      `SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }`,
    );
    const graphs = res.type === 'bindings' && res.bindings
      ? res.bindings.map(b => b.g?.value).filter((g): g is string => !!g)
      : [];
    // Stale per-user inferred graphs whose user graph is gone must be cleared too.
    const inferredUserPrefix = `urn:${agentId}:inferred:user:`;
    const userGraphs = graphs.filter(g => g.startsWith(userPrefix));
    const orphans = graphs.filter(
      g => g.startsWith(inferredUserPrefix)
        && !userGraphs.includes(`${userPrefix}${g.slice(inferredUserPrefix.length)}`),
    );
    const shared = await this.rebuildInferredGraphFor(agentId, GraphUriResolver.getWorldviewGraph(agentId));
    const perUser: Record<string, number> = {};
    for (const g of userGraphs) {
      perUser[g.slice(userPrefix.length)] = await this.rebuildInferredGraphFor(agentId, g);
    }
    for (const g of orphans) await this.triplestore.update(`CLEAR SILENT GRAPH ${sparqlIri(g)}`);
    return { shared, perUser };
  }

  /** Reasoner built-ins (owl:Thing / owl:Nothing bookkeeping) are not derivations worth storing. */
  private static isReasonerBuiltin(t: { subject: string; predicate: string; object: unknown }): boolean {
    const OWL = 'http://www.w3.org/2002/07/owl#';
    return t.subject === `${OWL}Thing` || t.subject === `${OWL}Nothing`
      || (t.predicate === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
        && typeof t.object === 'object' && t.object !== null
        && (t.object as { value?: string }).value === `${OWL}Thing`);
  }

  /** All blank-node-free triples of a graph, as reasoner input. */
  private async readGraphTriples(graph: string): Promise<Array<{
    subject: string; predicate: string;
    object: { type: 'uri'; value: string } | { type: 'literal'; value: string; language?: string };
  }>> {
    const res = await this.triplestore.query(
      `SELECT ?s ?p ?o WHERE { GRAPH ${sparqlIri(graph)} { ?s ?p ?o } }`,
    );
    if (res.type !== 'bindings' || !res.bindings) return [];
    const out = [];
    for (const b of res.bindings) {
      const s = b.s, p = b.p, o = b.o;
      if (!s || !p || !o || s.type !== 'uri' || o.type === 'bnode') continue;
      out.push({
        subject: s.value,
        predicate: p.value,
        object: o.type === 'uri'
          ? { type: 'uri' as const, value: o.value }
          : { type: 'literal' as const, value: o.value, ...(o.language ? { language: o.language } : {}) },
      });
    }
    return out;
  }

  /**
   * Route a fact to its correct Named Graph per the knowledge-graph concept.
   *
   * Important: urn:<agent>:self is WRITE-PROTECTED (concept §2 — "nur durch
   * Administration"). The runtime ingestion pipeline must therefore NEVER
   * route a fact there, even when the fact is phrased about the agent.
   *
   * Routing rules for the owner:
   *   - Fact about the user themselves (subject is a user alias)
   *       → urn:<agent>:user:<userId>
   *   - Fact the user states about the agent (expectation/wish)
   *       → urn:<agent>:user:<userId>  (re-anchored to the user node)
   *   - Everything else stated by the user — third parties (Anna, Tom),
   *     pets (Felix), world knowledge ("Paris is the capital of France")
   *       → urn:<agent>:worldview
   *   - Agent/tool-derived facts
   *       → urn:<agent>:worldview
   *
   * Privacy rule for everyone who is not the owner (`isOwner` is not `true`):
   *   1. EVERY fact goes to that person's own graph `urn:<agent>:user:<userId>`,
   *      whatever its subject and whatever its `sourceKind`. The source is
   *      chosen by the model, so it must never decide who gets to read a fact.
   *      The worldview is shown to every user; only the owner writes to it.
   *   2. A context without a `userId` has no own graph. It is refused, never
   *      sent to the worldview.
   *   3. A non-owner whose id is the owner's key is refused as well: that graph
   *      belongs to the owner.
   *
   * Every write and lookup path (store, duplicate check, re-assertion, preview,
   * supersession) takes its graph from here, so a non-owner can neither replace
   * nor confirm a fact outside their own graph.
   */
  private resolveTargetGraph(fact: FactInput, context: FactContext): string {
    if (context.isOwner !== true) {
      if (!context.userId) {
        throw new Error('A fact from a non-owner needs a user id: without one there is no private graph to store it in.');
      }
      if (context.userId === OWNER_USER_KEY) {
        throw new Error(`A non-owner cannot store facts under the reserved user id "${OWNER_USER_KEY}".`);
      }
      return GraphUriResolver.getUserGraph(context.agentId, context.userId);
    }
    if (context.userId) {
      const isUserSubject = isUserAliasSubject(fact.subject);
      // A user EXPECTATION/REQUEST about the agent is re-anchored to the user
      // node, so it belongs in the per-user graph. A DESCRIPTIVE / identity fact
      // about the agent must NOT go there — it stays on the agent entity and
      // routes to the (shared) worldview graph, never the write-protected self
      // graph and never the owner's user graph. (#1035)
      const isAgentExpectation = this.isAboutAgent(fact, context.agentId) && this.isExpectationPredicate(fact.predicate);
      if (isUserSubject || isAgentExpectation) {
        return GraphUriResolver.getUserGraph(context.agentId, context.userId);
      }
    }
    return GraphUriResolver.getWorldviewGraph(context.agentId);
  }

  /**
   * True when a fact is grammatically about the agent ("Ontofelia ...",
   * subjectType 'Agent', a SELF_ALIAS subject, or — when `agentId` is given —
   * the agent's own display name in any spelling).
   *
   * The subject-side identity test delegates to the SHARED `denotesAgent`
   * helper (#1035 M1) so it can never drift from the object-side G1 sameAs
   * guard. `agentId` is optional so callers that only need the structural
   * `subjectType`/SELF_ALIAS check (and the private-method tests) still work.
   *
   * NOTE: being "about the agent" does NOT by itself trigger a re-anchor onto
   * the user node. Only the subset whose predicate is an expectation/request
   * (see `isExpectationPredicate`) is re-anchored; descriptive/identity agent
   * facts stay on the agent entity. (#1035)
   */
  private isAboutAgent(fact: FactInput, agentId?: string): boolean {
    if (fact.subjectType === 'Agent') return true;
    const subjectLc = (fact.subject || '').trim().toLowerCase();
    if (KnowledgeEngine.SELF_ALIASES.has(subjectLc)) return true;
    return agentId ? this.denotesAgent(fact.subject, agentId) : false;
  }

  /**
   * Find existing accepted claims that contradict a new fact: same canonical
   * subject and predicate, but a different object. Used by belief revision.
   *
   * The query is scoped to this agent's claims graph and ignores claims that
   * are already superseded/retracted/rejected — only currently accepted
   * claims compete with the incoming fact. Only claims asserted in the graph
   * the new fact is written to can compete: a fact in one user's graph never
   * retires a claim (or deletes a triple) that lives in another graph.
   */
  private async findConflictingClaims(
    subjectUri: string,
    predicateUri: string,
    newObjectTriple: string,
    agentId: string,
    targetGraph: string,
  ): Promise<Array<{ claimUri: string; objectTriple: string; assertedInGraph: string }>> {
    const claimsGraph = GraphUriResolver.getClaimsGraph(agentId);
    const sparql = `
      PREFIX core: <urn:shared:ontology#>
      SELECT ?claim ?o ?g WHERE {
        GRAPH ${sparqlIri(claimsGraph)} {
          ?claim a core:Claim ;
                 core:claimSubject    ${sparqlIri(subjectUri)} ;
                 core:claimPredicate  ${sparqlIri(predicateUri)} ;
                 core:claimObject     ?o ;
                 core:assertedInGraph ?g ;
                 core:status          "accepted" .
          FILTER (?g = ${sparqlIri(targetGraph)})
        }
      }
    `;
    try {
      const res = await this.triplestore.query(sparql);
      if (res.type !== 'bindings' || !res.bindings) return [];
      const out: Array<{ claimUri: string; objectTriple: string; assertedInGraph: string }> = [];
      for (const b of res.bindings) {
        const claimUri = b['claim']?.value;
        const oTerm = b['o'];
        const g = b['g']?.value;
        if (!claimUri || !oTerm || !g) continue;
        if (g !== targetGraph) continue; // defence in depth: same graph only
        // Store-derived terms are re-validated, never trusted: a claim whose
        // object or graph cannot be rendered safely is skipped (and logged),
        // so it can neither be matched nor retired through generated text.
        let oTriple: string;
        try {
          sparqlIri(claimUri);
          sparqlIri(g);
          oTriple = oTerm.type === 'uri' ? sparqlIri(oTerm.value) : sparqlStringLiteral(oTerm.value);
        } catch (err) {
          console.warn(
            `[KnowledgeEngine] skipping stored claim with an unsafe term: ${(err as Error).message}`,
          );
          continue;
        }
        if (oTriple === newObjectTriple) continue; // not a conflict — same fact
        out.push({ claimUri, objectTriple: oTriple, assertedInGraph: g });
      }
      return out;
    } catch (e) {
      console.warn(`[KnowledgeEngine] findConflictingClaims query failed (agentId=${agentId}, subject=${subjectUri}, predicate=${predicateUri}):`, e instanceof Error ? e.message : String(e));
      return [];
    }
  }

  /**
   * Check whether a predicate is declared as owl:FunctionalProperty in the
   * TBox or agent-local schema. Functional properties are single-valued:
   * a new value supersedes any existing value. Non-functional properties
   * (the default in OWL) are multi-valued: multiple values coexist.
   */
  private async isFunctionalProperty(predicateUri: string, agentId: string): Promise<boolean> {
    const valuesG = this.graphValuesClause(
      [...this.tboxGraphsFor(agentId), GraphUriResolver.getSchemaGraph(agentId)],
      '?g',
    );
    try {
      return await this.triplestore.ask(
        `ASK { ${valuesG} GRAPH ?g { ${sparqlIri(predicateUri)} a <${OWL_FUNCTIONAL_PROPERTY}> } }`
      );
    } catch (e) {
      console.warn(`[KnowledgeEngine] isFunctionalProperty query failed (predicate=${predicateUri}); conservative default: treating as non-functional (multi-valued):`, e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  /**
   * Belief revision: retire a superseded claim and remove its base triple.
   * The claim object stays in the claims graph with status "superseded" so
   * the history is preserved (concept §4 — explainable change). A conflict
   * record is also written so the supersession is visible to monitoring.
   * The old claim points forward to the claim that replaced it
   * (core:supersededBy) and the Conflict names both sides, so history can be
   * walked old → new: what replaced this, when, and why.
   */
  private async retireSupersededClaim(
    claim: { claimUri: string; objectTriple: string; assertedInGraph: string },
    agentId: string,
    supersedingClaimUri: string,
    opts: { skipRetraction?: boolean } = {},
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const conflictsGraph = GraphUriResolver.getConflictsGraph(agentId);
    const conflictUri = `urn:ontofelia:conflict:${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // Read the claim's terms first, then validate EVERY store-derived term
    // before the first write. Retirement is all-or-nothing: a claim whose
    // terms cannot be rendered safely is left untouched (still accepted, base
    // triple still present, no half-superseded state) and the caller is told.
    // claim.objectTriple was rendered by findConflictingClaims (validated).
    let claimIri: string;
    let assertedGraphIri: string;
    let conflictsGraphIri: string;
    let conflictIri: string;
    let supersedingIri: string;
    let baseTriple: string | undefined;
    let retired: Triple | undefined;
    try {
      claimIri = sparqlIri(claim.claimUri);
      assertedGraphIri = sparqlIri(claim.assertedInGraph);
      conflictsGraphIri = sparqlIri(conflictsGraph);
      conflictIri = sparqlIri(conflictUri);
      supersedingIri = sparqlIri(supersedingClaimUri);

      const claimDetails = await this.triplestore.query(`
        PREFIX core: <urn:shared:ontology#>
        SELECT ?s ?p ?o WHERE {
          GRAPH ?g {
            ${claimIri} core:claimSubject ?s ;
                                core:claimPredicate ?p ;
                                core:claimObject ?o .
          }
        } LIMIT 1
      `);
      if (claimDetails.type === 'bindings' && claimDetails.bindings && claimDetails.bindings.length > 0) {
        const s = claimDetails.bindings[0]['s']?.value;
        const p = claimDetails.bindings[0]['p']?.value;
        const oTerm = claimDetails.bindings[0]['o'];
        if (s && p) {
          baseTriple = `${sparqlIri(s)} ${sparqlIri(p)} ${claim.objectTriple} .`;
          if (oTerm) {
            retired = {
              subject: s,
              predicate: p,
              object: oTerm.type === 'uri'
                ? { type: 'uri', value: oTerm.value }
                : { type: 'literal', value: oTerm.value, language: oTerm.language },
            };
          }
        }
      }
    } catch (err) {
      console.warn(
        `[KnowledgeEngine] not superseding claim "${String(claim.claimUri).slice(0, 80)}": ` +
        `unsafe or unreadable store term (${(err as Error).message})`,
      );
      return false;
    }

    // Drop the obsolete claim's accepted status and flag it superseded.
    await this.triplestore.update(`
      PREFIX core: <urn:shared:ontology#>
      DELETE { GRAPH ?g { ${claimIri} core:status "accepted" . } }
      INSERT {
        GRAPH ?g {
          ${claimIri} core:status "superseded" .
          ${claimIri} core:supersededAt ${sparqlStringLiteral(now)}^^<http://www.w3.org/2001/XMLSchema#dateTime> .
          ${claimIri} core:supersededBy ${supersedingIri} .
        }
      }
      WHERE { GRAPH ?g { ${claimIri} core:status "accepted" . } }
    `);

    // Remove the base triple — it is no longer accepted as true.
    if (baseTriple) {
      await this.triplestore.update(`
        DELETE DATA {
          GRAPH ${assertedGraphIri} {
            ${baseTriple}
          }
        }
      `);

      // Truth maintenance: a retired base triple may have supported
      // entailments in the inferred graph. With the base triple already
      // removed from the live store, materialize() over the retired triple
      // yields exactly the inferences it (and nothing else) caused — any
      // entailment still independently derivable is excluded by the diff,
      // so we never over-retract. Without this step the inferred graph
      // accumulates stale conclusions after every belief revision.
      // When the reasoning gate deferred this write, the inferred graphs are
      // marked stale and the catch-up rebuilds them from the facts, which
      // drops this triple's entailments; no reasoner run happens here.
      if (this.reasoner && retired && !opts.skipRetraction) {
        try {
          const scope = GraphUriResolver.getInferenceScope(agentId, claim.assertedInGraph);
          const stale = await this.reasoner.materialize([retired], scope.aboxGraphs);
          if (stale.length > 0) {
            const inferredGraph = sparqlIri(scope.inferredGraph);
            // Best-effort and per triple: a stale entailment that cannot be
            // rendered safely is skipped (logged), the rest are still removed.
            const rendered: string[] = [];
            for (const t of stale) {
              try {
                rendered.push(sparqlTripleLine(t));
              } catch (err) {
                console.warn(
                  `[KnowledgeEngine] skipping stale inferred triple with an unsafe term: ${(err as Error).message}`,
                );
              }
            }
            if (rendered.length > 0) {
              await this.triplestore.update(
                `DELETE DATA { GRAPH ${inferredGraph} {\n${rendered.join('\n')}\n} }`,
              );
            }
          }
        } catch (e) {
          // Truth maintenance is best-effort — never block belief revision.
          // But a failure here means the inferred graph may still hold
          // conclusions drawn from a base triple that is no longer there,
          // so it must not vanish silently: log, count, and keep it as an
          // open repair (see PendingTruthMaintenance — no retry/persistence
          // in this slice, that is a later decision).
          this.recordBestEffortFailure(
            'truthMaintenance',
            'truth maintenance failed',
            { agentId, graph: claim.assertedInGraph, claim: claim.claimUri },
            e,
          );
          this.pushPendingTruthMaintenance({
            claimUri: claim.claimUri,
            graph: claim.assertedInGraph,
            subject: retired.subject,
            predicate: retired.predicate,
            failedAt: new Date().toISOString(),
            error: (e as Error)?.message ?? String(e),
          });
        }
      }
    }

    // Materialize a Conflict object so the audit trail is queryable.
    await this.triplestore.update(`
      PREFIX core: <urn:shared:ontology#>
      INSERT DATA {
        GRAPH ${conflictsGraphIri} {
          ${conflictIri} a core:Conflict ;
            core:conflictType "supersession" ;
            core:supersededClaim ${claimIri} ;
            core:supersedingClaim ${supersedingIri} ;
            core:detectedAt "${now}" ;
            core:status "resolved" .
        }
      }
    `);
    return true;
  }

  /**
   * Read-only preview of what `storeFact` would do with each fact: the graph it
   * would land in, whether it is a duplicate, and which accepted claims it
   * would supersede. Writes nothing: entities and predicates are resolved with
   * the same lookups `storeFact` uses, minus the INSERTs — a predicate that does
   * not exist yet is simply non-functional. Each fact is judged against the
   * current store only, not against earlier facts of the same batch.
   */
  async previewFacts(facts: FactInput[], context: FactContext): Promise<FactPreview[]> {
    const out: FactPreview[] = [];
    for (const fact of facts) {
      if (fact.sourceUri) assertValidEvidenceSourceUri(fact.sourceUri);
      const targetGraph = this.assertGraph(this.resolveTargetGraph(fact, context));
      if (await this.isDuplicate(fact, context.agentId, context)) {
        out.push({ fact, targetGraph, duplicate: true, wouldSupersede: [] });
        continue;
      }
      const scope = { agentId: context.agentId, userId: context.userId };
      const subject = await this.lookupEntityUri(
        fact.subject, fact.subjectType, targetGraph, this.canonicalSubjectUri(fact, context), scope,
      );
      const predicateUri = BUILTIN_NAMESPACES.some(ns => this.toPropertyUri(fact.predicate).startsWith(ns))
        ? this.toPropertyUri(fact.predicate)
        : (await this.findPropertyByLabel(fact.predicate, context.agentId, this.privateSchemaUser(context))) ?? this.toPropertyUri(fact.predicate);
      let objectTriple: string;
      if (fact.objectType === 'literal' || !fact.objectType) {
        objectTriple = sparqlStringLiteral(fact.object);
      } else {
        const obj = await this.lookupEntityUri(fact.object, fact.objectType, targetGraph, undefined, scope);
        objectTriple = sparqlIri(obj.uri);
      }
      let wouldSupersede: string[] = [];
      if (fact.status !== 'rejected' && await this.isFunctionalProperty(predicateUri, context.agentId)) {
        const conflicting = await this.findConflictingClaims(
          subject.uri, predicateUri, objectTriple, context.agentId, targetGraph,
        );
        wouldSupersede = conflicting.map(c => c.claimUri);
      }
      out.push({ fact, targetGraph, duplicate: false, wouldSupersede });
    }
    return out;
  }

  /**
   * Read-only: does the agent's evidence graph already hold an evidence with
   * exactly this `sourceUri` and `contentHash`? Used to detect unchanged
   * documents before re-importing them.
   */
  async hasEvidence(agentId: string, sourceUri: string, contentHash: string): Promise<boolean> {
    assertValidEvidenceSourceUri(sourceUri);
    if (!/^sha256:[0-9a-f]{64}$/.test(contentHash)) {
      throw new Error('Invalid contentHash: expected sha256:<64 hex>');
    }
    const evidenceGraph = this.assertGraph(GraphUriResolver.getEvidenceGraph(agentId));
    const res = await this.triplestore.query(`
      ASK { GRAPH ${sparqlIri(evidenceGraph)} {
        ?e <urn:shared:ontology#sourceUri> ${sparqlIri(sourceUri)} ;
           <urn:shared:ontology#contentHash> ${sparqlStringLiteral(contentHash)} .
      } }
    `);
    return res.type === 'boolean' && res.boolean === true;
  }

  /**
   * The content hash of the last COMPLETED import of a source (every fact of it
   * stored), or undefined when none is recorded. Unlike `hasEvidence`, a
   * partially imported source never answers here.
   */
  async importCompletedHash(agentId: string, sourceUri: string): Promise<string | undefined> {
    assertValidEvidenceSourceUri(sourceUri);
    const evidenceGraph = this.assertGraph(GraphUriResolver.getEvidenceGraph(agentId));
    const res = await this.triplestore.query(`
      SELECT ?h WHERE { GRAPH ${sparqlIri(evidenceGraph)} {
        ${sparqlIri(sourceUri)} <urn:shared:ontology#importCompletedHash> ?h .
      } }
    `);
    return res.bindings?.[0]?.['h']?.value;
  }

  /**
   * Records that the import of a source completed with this hash; replaces any
   * earlier value. Without a hash the record is only removed (an import starts).
   */
  async recordImportCompleted(agentId: string, sourceUri: string, contentHash?: string): Promise<void> {
    assertValidEvidenceSourceUri(sourceUri);
    if (contentHash !== undefined && !/^sha256:[0-9a-f]{64}$/.test(contentHash)) {
      throw new Error('Invalid contentHash: expected sha256:<64 hex>');
    }
    const g = sparqlIri(this.assertGraph(GraphUriResolver.getEvidenceGraph(agentId)));
    const s = sparqlIri(sourceUri);
    const p = '<urn:shared:ontology#importCompletedHash>';
    await this.triplestore.update(`
      DELETE { GRAPH ${g} { ${s} ${p} ?old } }
      ${contentHash === undefined ? '' : `INSERT { GRAPH ${g} { ${s} ${p} ${sparqlStringLiteral(contentHash)} } }`}
      WHERE { OPTIONAL { GRAPH ${g} { ${s} ${p} ?old } } }
    `);
  }

  /**
   * Read-only SELECT for the Vault-LD export. The caller names every graph by
   * explicit IRI; a query that reads a variable graph (`GRAPH ?g`), federates
   * (`SERVICE`), imports a dataset (`FROM`) or is not a SELECT is refused.
   */
  async selectExplicitGraphs(sparql: string): Promise<Array<Record<string, { type: string; value: string; datatype?: string; 'xml:lang'?: string; language?: string }>>> {
    const body = sparql;
    if (!/^\s*(PREFIX\s+[^\s:]*:\s*<[^>]*>\s*)*SELECT\b/i.test(body)
      || /\bGRAPH\s*[?$]/i.test(body) || /\b(SERVICE|FROM)\b/i.test(body)) {
      throw new Error('selectExplicitGraphs: only a SELECT over explicitly named graphs is allowed');
    }
    const res = await this.triplestore.query(sparql);
    return (res.bindings ?? []) as never;
  }

  /**
   * Read-only: the `sourceUri`s of the evidence behind each claim. A claim
   * without document evidence maps to an empty list. Claim URIs must be IRIs.
   */
  async claimSourceUris(agentId: string, claimUris: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const c of claimUris) {
      try {
        sparqlIri(c);
      } catch {
        throw new Error('Invalid claim URI');
      }
      out.set(c, []);
    }
    if (claimUris.length === 0) return out;
    const claimsGraph = this.assertGraph(GraphUriResolver.getClaimsGraph(agentId));
    const evidenceGraph = this.assertGraph(GraphUriResolver.getEvidenceGraph(agentId));
    const res = await this.triplestore.query(`
      SELECT ?c ?u WHERE {
        VALUES ?c { ${claimUris.map(c => sparqlIri(c)).join(' ')} }
        GRAPH ${sparqlIri(claimsGraph)} { ?c <urn:shared:ontology#hasEvidence> ?e }
        GRAPH ${sparqlIri(evidenceGraph)} { ?e <urn:shared:ontology#sourceUri> ?u }
      }
    `);
    for (const row of res.bindings ?? []) {
      out.get(row['c'].value)?.push(row['u'].value);
    }
    return out;
  }

  /**
   * A user stated a triple that already exists. Find the one existing claim it
   * re-asserts and add an Evidence record for this statement to it (source span,
   * session, time). No second claim is minted and no triple is written.
   *
   * The claim counts as "the same" only when ALL of these hold:
   *  - it sits in the graph {@link resolveTargetGraph} picks for THIS sender
   *    (`assertedInGraph`): their own user graph or, for the owner, the
   *    worldview; never another user's graph;
   *  - its subject, predicate and object are the terms the duplicate check used;
   *  - its status is `accepted`;
   *  - it is not `core:privacyClass "secret"`;
   *  - it is not a consolidation (`sourceKind` `consolidation-episodic` or
   *    `consolidation-preference`), which is a derived copy and not something a
   *    user stated.
   * If several qualify, the oldest (`learnedAt`, then IRI) is used. Returns its
   * IRI, or `undefined` when nothing qualifies (then nothing is written).
   * Best effort: a failure here never turns a duplicate into an error.
   */
  private async recordReassertion(fact: FactInput, context: FactContext): Promise<string | undefined> {
    try {
      const { subjectUri, predicateUri, objectClause } = await this.duplicateTerms(fact, context.agentId, context);
      const targetGraph = this.assertGraph(this.resolveTargetGraph(fact, context));
      const claimsGraph = this.assertGraph(GraphUriResolver.getClaimsGraph(context.agentId));
      const ONT = 'urn:shared:ontology#';
      const res = await this.triplestore.query(`
        SELECT ?c WHERE { GRAPH ${sparqlIri(claimsGraph)} {
          ?c a <${ONT}Claim> ;
             <${ONT}claimSubject> ${sparqlIri(subjectUri)} ;
             <${ONT}claimPredicate> ${sparqlIri(predicateUri)} ;
             <${ONT}claimObject> ${objectClause} ;
             <${ONT}assertedInGraph> ${sparqlIri(targetGraph)} ;
             <${ONT}status> "accepted" .
          OPTIONAL { ?c <${ONT}learnedAt> ?learned . }
          FILTER NOT EXISTS { ?c <${ONT}privacyClass> "secret" }
          FILTER NOT EXISTS { ?c <${ONT}sourceKind> "consolidation-episodic" }
          FILTER NOT EXISTS { ?c <${ONT}sourceKind> "consolidation-preference" }
        } } ORDER BY ?learned ?c LIMIT 1`);
      const claimUri = res.bindings?.[0]?.c?.value;
      if (!claimUri) return undefined;

      const evidence = await this.claimService.createEvidence(context.agentId, {
        evidenceType: fact.evidenceType ?? 'message-span',
        sourceUri: fact.sourceUri,
        contentHash: fact.contentHash,
        sourceMessageId: fact.sourceMessageId,
        sessionId: context.sessionId,
        channel: fact.channel,
        rawText: fact.sourceSpan,
      });
      await this.triplestore.update(`INSERT DATA { GRAPH ${sparqlIri(claimsGraph)} {
        ${sparqlIri(claimUri)} <${ONT}hasEvidence> ${sparqlIri(evidence.uri)} .
        ${sparqlIri(claimUri)} <${ONT}evidenceGraph> ${sparqlIri(evidence.graph)} .
      } }`);
      return claimUri;
    } catch {
      return undefined;
    }
  }

  /**
   * Store a fact as real RDF triples in the ABox, with provenance.
   * Automatically resolves entities and properties (creating them if needed).
   * Skips storage if the exact triple already exists (duplicate detection).
   */
  async storeFact(fact: FactInput, context: FactContext): Promise<StoreResult> {
    // A hostile sourceUri is rejected before any write (it becomes an IRI in the evidence).
    if (fact.sourceUri) assertValidEvidenceSourceUri(fact.sourceUri);

    // Coalesce every write this call performs (worldview/claim/evidence/
    // inferred …) into a single durable flush on backends that support
    // batching (Oxigraph). Adapters without `batch()` (Fuseki, in-memory)
    // run the body directly — their writes don't pay a per-write full-dataset
    // serialisation cost, so there is nothing to coalesce.
    return this.triplestore.batch
      ? this.triplestore.batch(() => this.storeFactUnbatched(fact, context))
      : this.storeFactUnbatched(fact, context);
  }

  /**
   * Read-only: the subject, predicate and object IRIs a first store of `fact`
   * returns (user node, agent entity or label match for the subject, resolved
   * predicate, resolved entity or literal for the object), without writing.
   * The duplicate path of `storeFact` uses it so a re-assertion names the same
   * terms as the claim it points at.
   */
  private async lookupFactTerms(
    fact: FactInput,
    context: FactContext,
  ): Promise<{ subjectUri: string; predicateUri: string; objectUri: string }> {
    const targetGraph = this.assertGraph(this.resolveTargetGraph(fact, context));
    const scope = { agentId: context.agentId, userId: context.userId };
    const subject = await this.lookupEntityUri(
      fact.subject, fact.subjectType, targetGraph, this.canonicalSubjectUri(fact, context), scope,
    );
    const builtinUri = this.toPropertyUri(fact.predicate);
    const predicateUri = BUILTIN_NAMESPACES.some(ns => builtinUri.startsWith(ns))
      ? builtinUri
      : (await this.findPropertyByLabel(fact.predicate, context.agentId, this.privateSchemaUser(context))) ?? builtinUri;
    const objectUri = fact.objectType === 'literal' || !fact.objectType
      ? fact.object
      : (await this.lookupEntityUri(fact.object, fact.objectType, targetGraph, undefined, scope)).uri;
    return { subjectUri: subject.uri, predicateUri, objectUri };
  }

  private async storeFactUnbatched(fact: FactInput, context: FactContext): Promise<StoreResult> {
    // Duplicate check — skip if triple already exists
    if (await this.isDuplicate(fact, context.agentId, context)) {
      // Only when the caller asks for it (episodic memory on): a re-assertion
      // is recorded as evidence on the existing claim and its IRI is returned.
      const reassertedClaimUri = context.recordReassertion === true
        ? await this.recordReassertion(fact, context)
        : undefined;
      const terms = await this.lookupFactTerms(fact, context);
      return {
        success: true,
        ...terms,
        newEntities: [],
        newProperties: [],
        tripleCount: 0,  // 0 = duplicate, not stored
        ...(reassertedClaimUri ? { reassertedClaimUri } : {}),
      };
    }

    // Determine target graph (see docs/knowledge-graph-concept.md §2):
    //   - any fact of a non-owner         → urn:<agent>:user:<userId>
    //   - the owner's facts about themselves → urn:<agent>:user:<userId>
    //   - the owner's other facts         → urn:<agent>:worldview
    // The write-protected urn:<agent>:self is never a target.
    // Validate up-front: a non-conformant graph is rejected before any write,
    // so a buggy agentId or a hallucinated target can never reach the store.
    const targetGraph = this.assertGraph(this.resolveTargetGraph(fact, context));

    const newEntities: string[] = [];
    const newProperties: string[] = [];

    // 1. Resolve subject entity.
    //    - If the subject denotes the current user (a user alias, or a user
    //      EXPECTATION/REQUEST re-anchored onto the user), pin it to the
    //      canonical user URI so all user facts share one node.
    //    - Otherwise, if it is a DESCRIPTIVE / identity fact about the agent,
    //      pin it to the canonical AGENT entity so agent self-facts share one
    //      node and never collapse onto the owner. (#1035)
    const userCanonical = this.canonicalUserUri(fact.subject, fact, context) ?? undefined;
    // canonicalSubjectUri is the single source of truth shared with isDuplicate
    // (#1035 M3): user node → agent entity → slug. It always returns a URI, so
    // we always pin the subject explicitly and the dedup key matches the write
    // key for every subject class (incl. a `self`-alias subject).
    const subjectCanonical = this.canonicalSubjectUri(fact, context);
    const scope = { agentId: context.agentId, userId: context.userId };
    const subject = await this.resolveEntity(fact.subject, fact.subjectType, targetGraph, subjectCanonical, scope);
    if (subject.isNew) newEntities.push(subject.uri);

    // 2. Resolve property. A predicate that is new is registered in the
    //    agent-local schema graph (the shared TBox stays admin-only); a
    //    non-owner's one in that user's own schema graph. The
    //    fact is usable immediately — no proposal staging.
    const predicate = await this.resolveProperty(fact.predicate, context.agentId, this.privateSchemaUser(context));
    if (predicate.isNew) newProperties.push(predicate.uri);

    // 3. Resolve object (entity or literal)
    let objectUri: string;
    let objectTriple: string;

    if (fact.objectType === 'literal' || !fact.objectType) {
      objectUri = fact.object;
      objectTriple = sparqlStringLiteral(fact.object);
    } else {
    const obj = await this.resolveEntity(fact.object, fact.objectType, targetGraph, undefined, scope);
    if (obj.isNew) newEntities.push(obj.uri);
    objectUri = obj.uri;
    objectTriple = sparqlIri(obj.uri);
  }

  const committed = await this.commitFact({
    fact, context, targetGraph,
    subjectUri: subject.uri, predicateUri: predicate.uri, objectUri, objectTriple, userCanonical,
  });
  const newClaimUri = committed.claimUri;

    return {
      success: true,
      subjectUri: subject.uri,
      predicateUri: predicate.uri,
      objectUri,
      newEntities,
      newProperties,
      tripleCount: 1,
      claimUri: newClaimUri,
    };
  }

  /**
   * Promote a fact that a user asserted in several episodes into THAT USER's own
   * graph `urn:<agent>:user:<userKey>` and nowhere else. This is the write half
   * of the episodic consolidation: it reuses the Claim/Evidence minting of
   * {@link storeFact} (`commitFact`) with `sourceKind "consolidation-episodic"`.
   *
   * The target graph is fixed by `userKey`; there is no parameter that selects
   * another graph, and the worldview is never a target. The three terms must
   * already be resolved (they come from existing claims), so nothing is
   * minted as an entity.
   *
   * Outcomes: `already-present` when the user graph already holds the triple or
   * an accepted claim for it (nothing is written, no second claim); `already-known`
   * when the worldview holds an independent accepted claim for it (nothing is
   * written); `conflict`
   * when the predicate is functional and the user graph already holds a
   * different accepted value (a count of earlier assertions never overrides what
   * the user's graph says now); otherwise `promoted`.
   */
  async promoteToUserGraph(p: {
    agentId: string;
    userKey: string;
    sessionId?: string;
    subjectUri: string;
    predicateUri: string;
    object: { kind: 'iri' | 'literal'; value: string };
    /** Episode IRIs the promotion stands on (linked from the evidence). */
    sourceEpisodes: string[];
    /** The claims those episodes stored (linked from the evidence). */
    supportClaims: string[];
    /** Deterministic hash of the promotion; stored as the claim's ingestion run. */
    claimHash: string;
    confidenceNumeric?: number;
    /**
     * Which consolidation promotes: `consolidation-episodic` (pattern 1, the
     * default) or `consolidation-preference` (pattern 3). Nothing else is accepted.
     */
    sourceKind?: 'consolidation-episodic' | 'consolidation-preference';
    /** Text of the evidence; defaults to the pattern 1 wording. */
    sourceSpan?: string;
  }): Promise<{ outcome: 'promoted' | 'already-present' | 'already-known' | 'conflict'; claimUri?: string; targetGraph: string }> {
    if (typeof p.userKey !== 'string' || p.userKey === '' || p.userKey === 'all') {
      throw new Error('promoteToUserGraph: a concrete user key is required');
    }
    const targetGraph = this.assertGraph(GraphUriResolver.getUserGraph(p.agentId, p.userKey));
    const subjectIri = sparqlIri(p.subjectUri);
    const predicateIri = sparqlIri(p.predicateUri);
    const objectTriple = p.object.kind === 'iri' ? sparqlIri(p.object.value) : sparqlStringLiteral(p.object.value);
    const claimsGraph = GraphUriResolver.getClaimsGraph(p.agentId);

    const present = await this.triplestore.ask(
      `ASK { GRAPH ${sparqlIri(targetGraph)} { ${subjectIri} ${predicateIri} ${objectTriple} } }`,
    );
    const claimed = await this.triplestore.ask(`
      ASK { GRAPH ${sparqlIri(claimsGraph)} {
        ?c a <urn:shared:ontology#Claim> ;
           <urn:shared:ontology#claimSubject> ${subjectIri} ;
           <urn:shared:ontology#claimPredicate> ${predicateIri} ;
           <urn:shared:ontology#claimObject> ${objectTriple} ;
           <urn:shared:ontology#assertedInGraph> ${sparqlIri(targetGraph)} ;
           <urn:shared:ontology#status> "accepted" .
      } }`);
    if (present || claimed) return { outcome: 'already-present', targetGraph };

    // The worldview already holds the triple as an accepted claim: a private
    // copy would be redundant, so nothing is written. The claims the episodes
    // themselves stored (`supportClaims`) are not "other knowledge" and are
    // left out of this test; only an independent worldview claim counts.
    const worldview = GraphUriResolver.getWorldviewGraph(p.agentId);
    const support = new Set(p.supportClaims);
    const known = await this.triplestore.query(`
      SELECT ?c WHERE { GRAPH ${sparqlIri(claimsGraph)} {
        ?c a <urn:shared:ontology#Claim> ;
           <urn:shared:ontology#claimSubject> ${subjectIri} ;
           <urn:shared:ontology#claimPredicate> ${predicateIri} ;
           <urn:shared:ontology#claimObject> ${objectTriple} ;
           <urn:shared:ontology#assertedInGraph> ${sparqlIri(worldview)} ;
           <urn:shared:ontology#status> "accepted" .
      } }`);
    if ((known.bindings ?? []).some((b) => !support.has(b.c.value))) {
      return { outcome: 'already-known', targetGraph };
    }

    if (await this.isFunctionalProperty(p.predicateUri, p.agentId)) {
      const conflicting = await this.findConflictingClaims(
        p.subjectUri, p.predicateUri, objectTriple, p.agentId, targetGraph,
      );
      if (conflicting.length > 0) return { outcome: 'conflict', targetGraph };
    }

    const fact: FactInput = {
      subject: p.subjectUri,
      predicate: p.predicateUri,
      object: p.object.value,
      objectType: p.object.kind === 'iri' ? 'Concept' : 'literal',
      sourceKind: p.sourceKind === 'consolidation-preference' ? 'consolidation-preference' : 'consolidation-episodic',
      evidenceType: 'consolidation',
      confidenceLabel: 'medium',
      confidenceNumeric: p.confidenceNumeric,
      sourceSpan: p.sourceSpan ?? `Consolidated from ${p.sourceEpisodes.length} episodes of one user.`,
    };
    const context: FactContext = {
      agentId: p.agentId,
      userId: p.userKey,
      sessionId: p.sessionId ?? 'consolidation',
      isOwner: p.userKey === 'owner',
      ingestionRunId: `consolidation:${p.claimHash}`,
    };
    const committed = await this.commitFact({
      fact,
      context,
      targetGraph,
      subjectUri: p.subjectUri,
      predicateUri: p.predicateUri,
      objectUri: p.object.value,
      objectTriple,
      evidenceLinks: { episodes: p.sourceEpisodes, claims: p.supportClaims },
    });
    return { outcome: 'promoted', claimUri: committed.claimUri, targetGraph };
  }

  /** The accepted claim pattern 3 minted for one promotion hash in the user's graph, if any (read-only). */
  async findConsolidatedPreferenceClaim(p: {
    agentId: string; userKey: string; subjectUri: string; predicateUri: string; claimHash: string;
  }): Promise<string | undefined> {
    if (p.userKey === '' || p.userKey === 'all' || !/^[0-9a-f]{64}$/.test(p.claimHash)) return undefined;
    const ONT = 'urn:shared:ontology#';
    const found = await this.triplestore.query(`
      SELECT ?c WHERE { GRAPH ${sparqlIri(GraphUriResolver.getClaimsGraph(p.agentId))} {
        ?c a <${ONT}Claim> ; <${ONT}claimSubject> ${sparqlIri(p.subjectUri)} ;
           <${ONT}claimPredicate> ${sparqlIri(p.predicateUri)} ;
           <${ONT}assertedInGraph> ${sparqlIri(this.assertGraph(GraphUriResolver.getUserGraph(p.agentId, p.userKey)))} ;
           <${ONT}sourceKind> "consolidation-preference" ;
           <${ONT}ingestionRunId> ${sparqlStringLiteral(`consolidation:${p.claimHash}`)} ;
           <${ONT}status> "accepted" .
      } } ORDER BY ?c LIMIT 1`);
    return found.bindings?.[0]?.['c']?.value;
  }

  /**
   * Whether one claim pattern 3 minted in the user's graph was withdrawn by the
   * system: status "superseded", with the preference source kind, on the given
   * subject and predicate (read-only). A claim the user retracted is not
   * "superseded" and does not count.
   */
  async isWithdrawnConsolidatedPreferenceClaim(p: {
    agentId: string; userKey: string; subjectUri: string; predicateUri: string; claimUri: string;
  }): Promise<boolean> {
    if (p.userKey === '' || p.userKey === 'all') return false;
    const ONT = 'urn:shared:ontology#';
    return this.triplestore.ask(`
      ASK { GRAPH ${sparqlIri(GraphUriResolver.getClaimsGraph(p.agentId))} {
        ${sparqlIri(p.claimUri)} a <${ONT}Claim> ; <${ONT}claimSubject> ${sparqlIri(p.subjectUri)} ;
           <${ONT}claimPredicate> ${sparqlIri(p.predicateUri)} ;
           <${ONT}assertedInGraph> ${sparqlIri(this.assertGraph(GraphUriResolver.getUserGraph(p.agentId, p.userKey)))} ;
           <${ONT}sourceKind> "consolidation-preference" ;
           <${ONT}status> "superseded" .
      } }`);
  }

  /**
   * Withdraw preferences the preference consolidation (pattern 3) promoted
   * earlier, because a different value now supersedes them: each is retired
   * through the belief-revision path ({@link retireSupersededClaim}), so the
   * claim stays in the claims graph with status "superseded" and a forward link
   * to the superseding claim, the base triple leaves the user graph, derived
   * triples are retracted and a Conflict record is written.
   *
   * What counts as pattern 3's own: an ACCEPTED claim with `sourceKind
   * "consolidation-preference"` and `ingestionRunId "consolidation:<hash>"` for
   * one of the given promotion hashes, asserted in the given user's graph on
   * the given subject and predicate. Nothing else is touched: a triple written
   * by another source has no such claim, and a claim of another source for the
   * very same text keeps the triple (the old claim is then left alone). The
   * target is fixed by `userKey`; no parameter selects another graph.
   *
   * @returns the claims that were withdrawn, with the object they carried.
   */
  async withdrawConsolidatedPreferences(p: {
    agentId: string;
    userKey: string;
    subjectUri: string;
    predicateUri: string;
    /** Promotion hashes (64 hex digits) of the values to withdraw. */
    claimHashes: string[];
    /** The claim that supersedes them. */
    supersedingClaimUri: string;
  }): Promise<Array<{ claimHash: string; claimUri: string; object: string }>> {
    if (typeof p.userKey !== 'string' || p.userKey === '' || p.userKey === 'all') {
      throw new Error('withdrawConsolidatedPreferences: a concrete user key is required');
    }
    const targetGraph = this.assertGraph(GraphUriResolver.getUserGraph(p.agentId, p.userKey));
    const claimsGraph = GraphUriResolver.getClaimsGraph(p.agentId);
    const ONT = 'urn:shared:ontology#';
    const subjectIri = sparqlIri(p.subjectUri);
    const predicateIri = sparqlIri(p.predicateUri);
    sparqlIri(p.supersedingClaimUri);
    const out: Array<{ claimHash: string; claimUri: string; object: string }> = [];
    for (const claimHash of [...new Set(p.claimHashes)]) {
      if (!/^[0-9a-f]{64}$/.test(claimHash)) continue;
      const found = await this.triplestore.query(`
        SELECT ?c ?o WHERE { GRAPH ${sparqlIri(claimsGraph)} {
          ?c a <${ONT}Claim> ;
             <${ONT}claimSubject> ${subjectIri} ;
             <${ONT}claimPredicate> ${predicateIri} ;
             <${ONT}claimObject> ?o ;
             <${ONT}assertedInGraph> ${sparqlIri(targetGraph)} ;
             <${ONT}sourceKind> "consolidation-preference" ;
             <${ONT}ingestionRunId> ${sparqlStringLiteral(`consolidation:${claimHash}`)} ;
             <${ONT}status> "accepted" .
        } }`);
      for (const b of found.bindings ?? []) {
        const claimUri = b['c']?.value;
        const oTerm = b['o'];
        if (!claimUri || !oTerm || claimUri === p.supersedingClaimUri) continue;
        let objectTriple: string;
        try {
          sparqlIri(claimUri);
          objectTriple = oTerm.type === 'uri' ? sparqlIri(oTerm.value) : sparqlStringLiteral(oTerm.value);
        } catch {
          continue;
        }
        // Another source holds an accepted claim for exactly this triple: the
        // triple is not pattern 3's alone, so it is left in place.
        const shared = await this.triplestore.ask(`
          ASK { GRAPH ${sparqlIri(claimsGraph)} {
            ?other a <${ONT}Claim> ;
                   <${ONT}claimSubject> ${subjectIri} ;
                   <${ONT}claimPredicate> ${predicateIri} ;
                   <${ONT}claimObject> ${objectTriple} ;
                   <${ONT}assertedInGraph> ${sparqlIri(targetGraph)} ;
                   <${ONT}status> "accepted" .
            FILTER (?other != ${sparqlIri(claimUri)})
          } }`);
        if (shared) continue;
        const done = await this.retireSupersededClaim(
          { claimUri, objectTriple, assertedInGraph: targetGraph }, p.agentId, p.supersedingClaimUri,
        );
        if (done) out.push({ claimHash, claimUri, object: oTerm.value });
      }
    }
    return out;
  }

  /**
   * The write half of {@link storeFact}, shared with the episodic consolidation
   * ({@link promoteToUserGraph}): belief revision on functional properties,
   * on-write materialization, the base triple, the owner name link, inferred
   * triples, then Evidence and Claim. Everything is resolved by the caller: the
   * target graph, the three terms and (for a user-stated name) the canonical
   * user node.
   */
  private async commitFact(a: {
    fact: FactInput;
    context: FactContext;
    targetGraph: string;
    subjectUri: string;
    predicateUri: string;
    objectUri: string;
    objectTriple: string;
    userCanonical?: string;
    /** Extra links written on the evidence: the episodes and claims it stands on. */
    evidenceLinks?: { episodes: string[]; claims: string[] };
  }): Promise<{ claimUri: string }> {
  const { fact, context, targetGraph, objectUri, objectTriple, userCanonical } = a;
  const subject = { uri: a.subjectUri };
  const predicate = { uri: a.predicateUri };
  // Truth-maintenance model: a new fact is accepted as true on arrival.
  // Contradictions are handled later by belief revision (status "superseded"),
  // not by a proposal gate. 'rejected' remains available for explicit removal.
  const status: 'accepted' | 'rejected' = fact.status === 'rejected'
    ? 'rejected'
    : 'accepted';

  // 3b. Belief revision: when a new accepted fact arrives with the same
  // subject+predicate but a different object, the old fact is superseded
  // (concept §4). We retire the old base triple AND mark the old claim
  // accordingly, then materialize a Conflict object so the supersession is
  // auditable. Without this step, "Anna wohnt in Köln, nicht Hamburg" would
  // leave both Köln and Hamburg in the graph forever.
  const supersededClaims: string[] = [];
  // The superseding claim's URI is minted here, before the old claim is
  // retired, so the old claim can point forward to it; createClaim below
  // stores the claim under exactly this URI.
  const newClaimUri = this.claimService.mintClaimUri();
  // Reasoning gate (off unless the owner sets `reasoning/asyncThreshold`): on a
  // large graph the synchronous materialisation is skipped and a background
  // catch-up rebuilds the inferred graphs later. Decided once, before the
  // belief revision, so a superseding write skips the reasoner too.
  const deferMaterialization = this.reasoner !== undefined && status === 'accepted'
    && await this.shouldDeferMaterialization(context.agentId, targetGraph);
  if (status === 'accepted') {
    // Only supersede when the predicate IS functional (owl:FunctionalProperty)
    // or there is a genuine logical contradiction. Multi-valued / time-
    // scopeable properties (worksAt, hasRole, memberOf, …) preserve all
    // values instead of collapsing to the last-ingested one. (#875)
    const functional = await this.isFunctionalProperty(predicate.uri, context.agentId);
    if (functional) {
      const conflicting = await this.findConflictingClaims(
        subject.uri, predicate.uri, objectTriple, context.agentId, targetGraph,
      );
      if (conflicting.length > 0) {
        for (const c of conflicting) {
          if (await this.retireSupersededClaim(
            c, context.agentId, newClaimUri, { skipRetraction: deferMaterialization },
          )) {
            supersededClaims.push(c.claimUri);
          }
        }
      }
    }
  }

  // 4a. On-write materialization MUST run BEFORE the insert.
  // materialize() computes reason(TBox+ABox+newFact) - reason(TBox+ABox).
  // If the new fact were already in ABox both sides would be equal and the
  // diff (the genuine inferences caused by the new fact) would always be
  // empty. That is why the inferred graph stayed dead even though the
  // reasoner itself works.
  let inferredTriples: Array<{ subject: string; predicate: string; object: unknown }> = [];
  if (this.reasoner && status === 'accepted' && !deferMaterialization) {
    const inputTriple: Triple = {
      subject: subject.uri,
      predicate: predicate.uri,
      object: fact.objectType === 'literal' || !fact.objectType
        ? { type: 'literal', value: fact.object }
        : { type: 'uri', value: objectUri },
    };
    try {
      // A private fact is reasoned over worldview + that user's graph; a
      // worldview fact over the worldview alone (see getInferenceScope).
      inferredTriples = await this.reasoner.materialize(
        [inputTriple],
        GraphUriResolver.getInferenceScope(context.agentId, targetGraph).aboxGraphs,
      );
    } catch (e) {
      // Reasoning is best-effort — never block ingestion if the reasoner trips.
      this.recordBestEffortFailure(
        'reasoning',
        'on-write reasoning failed',
        { agentId: context.agentId, graph: targetGraph, subject: subject.uri, predicate: predicate.uri },
        e,
      );
    }
  }

  // 4b. Insert the actual triple into the target graph ONLY if accepted.
  if (status === 'accepted') {
    await this.triplestore.update(`
      INSERT DATA {
        GRAPH ${sparqlIri(targetGraph)} {
          ${sparqlIri(subject.uri)} ${sparqlIri(predicate.uri)} ${objectTriple} .
        }
      }
    `);
  }

  // The skipped fact is in the store now (see InferredStaleTracker.touch).
  if (deferMaterialization) this.staleTracker.touch(context.agentId);

  // 4b-bis. Owner↔named-person entity resolution: when the user declares
  // their own name (e.g. "I am Alice", "my name is Alice"), materialize
  // an owl:sameAs link between the canonical user entity (entity:user:owner)
  // and the named person entity (entity:Alice). This ensures queries about
  // "the owner" reach the person's facts and vice versa. (#875 BUG 2)
  //
  // G2 (#1035): this fires ONLY when the subject genuinely denotes the OWNER
  // via a first-person/user alias — it MUST NOT fire on the agent re-anchor
  // path (a user expectation about the agent), so we gate on `userCanonical`
  // AND on the subject being a USER_ALIAS, not merely on a canonical subject.
  // G1 (#1035): never materialize owl:sameAs between the agent entity and the
  // owner in either direction — guarded by `objectDenotesAgent` below.
  const subjectIsUserAlias = isUserAliasSubject(fact.subject);
  if (status === 'accepted' && userCanonical && subjectIsUserAlias) {
    const predLc = fact.predicate.replace(/[-_\s]/g, '').toLowerCase();
    const NAME_PREDICATES = new Set(['name', 'hasname', 'fullname', 'firstname', 'lastname', 'vorname', 'nachname']);
    if (NAME_PREDICATES.has(predLc) && (fact.objectType === 'literal' || !fact.objectType)) {
      const namedEntityUri = this.toEntityUri(fact.object);
      // G1 (#1035 M1): refuse to link the owner to the agent. Use the SHARED
      // `denotesAgent` helper — the same identity test the subject-side
      // `isAboutAgent` uses — so the two can never drift onto different name
      // spellings. Raw slug equality on `agentEntityUri` alone missed alternate
      // display spellings like "Onto Felia" (→ slug entity:Onto_Felia), which
      // would otherwise mint a spurious owner↔name sameAs.
      const objectDenotesAgent = this.denotesAgent(fact.object, context.agentId);
      // Only link if it's a different URI (not already the user entity) and the
      // object does not denote the agent.
      if (namedEntityUri !== userCanonical && !objectDenotesAgent) {
        try {
          // Symmetric sameAs: both directions
          await this.triplestore.update(`
            PREFIX owl: <http://www.w3.org/2002/07/owl#>
            INSERT DATA {
              GRAPH ${sparqlIri(targetGraph)} {
                ${sparqlIri(userCanonical)} owl:sameAs ${sparqlIri(namedEntityUri)} .
                ${sparqlIri(namedEntityUri)} owl:sameAs ${sparqlIri(userCanonical)} .
              }
            }
          `);
        } catch (e) {
          // Entity resolution is best-effort — never block ingestion.
          this.recordBestEffortFailure(
            'entityResolution',
            'entity resolution failed',
            { agentId: context.agentId, graph: targetGraph, subject: userCanonical, object: namedEntityUri },
            e,
          );
        }
      }
    }
  }

  // 4c. Persist materialized inferences. Derivations from a user's private
  // graph go to that user's own inferred graph, never the shared one.
  if (status === 'accepted' && inferredTriples.length > 0) {
    const inferredGraph = this.assertGraph(
      GraphUriResolver.getInferenceScope(context.agentId, targetGraph).inferredGraph,
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await this.triplestore.insertTriples(inferredGraph, inferredTriples as any);
  }

    // 5. Store provenance (Evidence and Claim)
    let evidenceUri: string | undefined;
    let evidenceGraph: string | undefined;

    // Create Evidence if we have source text, a message ID or a source URI
    if (fact.sourceSpan || fact.sourceMessageId || fact.sourceUri) {
      const evidence = await this.claimService.createEvidence(context.agentId, {
        evidenceType: fact.evidenceType ?? 'message-span',
        sourceUri: fact.sourceUri,
        contentHash: fact.contentHash,
        sourceMessageId: fact.sourceMessageId,
        sessionId: context.sessionId,
        channel: fact.channel,
        rawText: fact.sourceSpan
      });
      evidenceUri = evidence.uri;
      evidenceGraph = evidence.graph;
      if (a.evidenceLinks) {
        const ONT = 'urn:shared:ontology#';
        const lines = [
          ...a.evidenceLinks.episodes.map((e) => `${sparqlIri(evidence.uri)} <${ONT}sourceEpisode> ${sparqlIri(e)} .`),
          ...a.evidenceLinks.claims.map((c) => `${sparqlIri(evidence.uri)} <${ONT}supportClaim> ${sparqlIri(c)} .`),
        ];
        if (lines.length > 0) {
          await this.triplestore.update(
            `INSERT DATA { GRAPH ${sparqlIri(evidence.graph)} {\n${lines.join('\n')}\n} }`,
          );
        }
      }
    }

    // All claims live in the agent claims graph — there is no proposal
    // staging graph in the truth-maintenance model.
    const claimsGraph = GraphUriResolver.getClaimsGraph(context.agentId);

    // Create the Claim
    await this.claimService.createClaim(
      context,
      fact,
      subject.uri,
      predicate.uri,
      objectTriple,
      targetGraph,
      claimsGraph,
      status,
      evidenceUri,
      evidenceGraph,
      newClaimUri,
    );

  return { claimUri: newClaimUri };
  }

  // ── Core Named Graphs ──

  /** Query a named graph and return predicate→value pairs */
  private async queryGraphFacts(graphUri: string): Promise<Array<{ predicate: string; value: string }>> {
    const sparql = `
      SELECT ?p ?o WHERE {
        GRAPH ${sparqlIri(graphUri)} { ?s ?p ?o }
      }
    `;
    const result = await this.triplestore.query(sparql);
    if (result.type !== 'bindings' || !result.bindings) return [];
    return result.bindings.map(b => ({
      predicate: b.p?.value || '',
      value: b.o?.value || ''
    }));
  }

  /** Query a named graph and return subject/predicate/value triples */
  private async queryGraphTriples(graphUri: string): Promise<Array<{ subject: string; predicate: string; value: string }>> {
    const sparql = `
      SELECT ?s ?p ?o WHERE {
        GRAPH ${sparqlIri(graphUri)} { ?s ?p ?o }
      }
    `;
    const result = await this.triplestore.query(sparql);
    if (result.type !== 'bindings' || !result.bindings) return [];
    return result.bindings.map(b => ({
      subject: b.s?.value || '',
      predicate: b.p?.value || '',
      value: b.o?.value || ''
    }));
  }

  /**
   * Subjects that LOOK like behavior directives — typed
   * `onto:BehaviorDirective` or carrying `onto:directiveText` — regardless of
   * whether the agent links to them. Used to keep directive-shaped triples
   * out of the generic identity bullets: an UNLINKED directive individual
   * renders nowhere (not as a directive, not as a flat bullet).
   */
  private directiveLikeSubjects(triples: Array<{ subject: string; predicate: string; value: string }>): Set<string> {
    const subjects = new Set<string>();
    for (const t of triples) {
      if (t.predicate === `${CORE_NS}directiveText`) subjects.add(t.subject);
      if (t.predicate === RDF_TYPE && t.value === `${CORE_NS}BehaviorDirective`) subjects.add(t.subject);
    }
    return subjects;
  }

  /** Drive-shaped counterpart of {@link directiveLikeSubjects}. */
  private driveLikeSubjects(triples: Array<{ subject: string; predicate: string; value: string }>): Set<string> {
    const subjects = new Set<string>();
    for (const t of triples) {
      if (t.predicate === `${COGT_NS}driveStatement`) subjects.add(t.subject);
      if (t.predicate === RDF_TYPE && t.value === `${COGT_NS}Drive`) subjects.add(t.subject);
    }
    return subjects;
  }

  /**
   * Extract `onto:BehaviorDirective` individuals from self-graph triples.
   * A subject counts as a directive only when it is BOTH directive-shaped
   * (typed as such or carrying `onto:directiveText`) AND linked from the
   * agent via `onto:hasDirective` — an unlinked `directiveText` triple
   * (e.g. injected without the linking triple) never renders. Graphs from
   * before the directive model simply yield an empty list (fallback:
   * nothing changes for them).
   */
  private extractDirectives(triples: Array<{ subject: string; predicate: string; value: string }>): Array<{
    subject: string; text: string; bindingness: string; priority: number; scope: string; label: string;
  }> {
    const linked = new Set(
      triples.filter(t => t.predicate === `${CORE_NS}hasDirective`).map(t => t.value),
    );
    const subjects = [...this.directiveLikeSubjects(triples)].filter(s => linked.has(s));
    return subjects.map(subject => {
      const of = (predicate: string) => triples.find(t => t.subject === subject && t.predicate === predicate)?.value;
      const priority = Number.parseFloat(of(`${CORE_NS}directivePriority`) ?? '');
      return {
        subject,
        text: of(`${CORE_NS}directiveText`) ?? '',
        bindingness: of(`${CORE_NS}bindingness`) ?? 'descriptive',
        priority: Number.isFinite(priority) ? priority : 0,
        scope: of(`${CORE_NS}directiveScope`) ?? '',
        label: of(RDFS_LABEL) ?? '',
      };
    });
  }

  /**
   * Extract `cogt:Drive` individuals (intrinsic motivation) from self-graph
   * triples. Same linkage requirement (`onto:hasDrive` from the agent) and
   * fallback semantics as {@link extractDirectives}.
   */
  private extractDrives(triples: Array<{ subject: string; predicate: string; value: string }>): Array<{
    subject: string; label: string; statement: string; rank: number;
  }> {
    const linked = new Set(
      triples.filter(t => t.predicate === `${CORE_NS}hasDrive`).map(t => t.value),
    );
    const subjects = [...this.driveLikeSubjects(triples)].filter(s => linked.has(s));
    return subjects.map(subject => {
      const of = (predicate: string) => triples.find(t => t.subject === subject && t.predicate === predicate)?.value;
      const rank = Number.parseFloat(of(`${COGT_NS}driveRank`) ?? '');
      return {
        subject,
        label: of(`${COGT_NS}driveLabel`) || this.predicateToLabel(subject),
        statement: of(`${COGT_NS}driveStatement`) ?? '',
        rank: Number.isFinite(rank) ? rank : 0,
      };
    });
  }

  /** Convert a predicate URI to a human-readable label */
  private predicateToLabel(uri: string): string {
    // Extract local name from URI (e.g. urn:ontofelia:core#personality → personality)
    const hash = uri.lastIndexOf('#');
    const slash = uri.lastIndexOf('/');
    const local = uri.substring(Math.max(hash, slash) + 1);
    // CamelCase to spaces
    return local.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
  }

  /**
   * Read self, setup, and user Named Graphs and serialize them
   * to a natural-language system prompt section.
   *
   * Three-tier persona rendering:
   *   1. "My Identity & Personality" — plain identity facts as flat bullets
   *      (as always), plus DESCRIPTIVE behavior directives as short bullets.
   *   2. "What drives me" — `cogt:Drive` individuals ordered by rank,
   *      first-person label + statement (rdfs:comment elaborations are not
   *      rendered, to keep the prompt lean).
   *   3. BINDING directives are NOT rendered here; the runtime appends them
   *      at the very end of the system prompt via
   *      {@link getBindingBehaviorSection} (recency dominates).
   *
   * Fallback: a self graph without directive/drive individuals (an old,
   * un-reseeded installation) renders exactly as before — one flat bullet
   * list, no drives section.
   */
  async getSystemPromptContext(agentId: string, userId: string): Promise<string> {
    const sections: string[] = [];

    const selfGraph = GraphUriResolver.getSelfGraph(agentId);
    const userGraph = GraphUriResolver.getUserGraph(agentId, userId);

    // Self graph → identity, descriptive directives, drives
    try {
      const selfTriples = await this.queryGraphTriples(selfGraph);
      if (selfTriples.length > 0) {
        const directives = this.extractDirectives(selfTriples);
        const drives = this.extractDrives(selfTriples);
        // Directive/drive individuals render in their own tiers; keep their
        // triples (and the linking triples) out of the generic bullets. The
        // exclusion uses the SHAPE-based subject sets (not the linked-only
        // extraction results) so an unlinked directive/drive individual is
        // excluded here too — it renders nowhere at all.
        const tierSubjects = new Set<string>([
          ...this.directiveLikeSubjects(selfTriples),
          ...this.driveLikeSubjects(selfTriples),
        ]);
        // The derived self-model (capabilities and constraints computed from
        // the tool registry and policies) is rendered only by the cognitive
        // `[Self]` block, behind its flag: its nodes and the triples that link
        // to them never become identity bullets.
        const derivedPrefix = GraphUriResolver.getSelfDerivedPrefix(agentId);
        const selfFacts = selfTriples.filter(t =>
          !tierSubjects.has(t.subject) &&
          t.predicate !== `${CORE_NS}hasDirective` &&
          t.predicate !== `${CORE_NS}hasDrive` &&
          !t.subject.startsWith(derivedPrefix) &&
          !t.value.startsWith(derivedPrefix)
        );

        const greetingFact = selfFacts.find(f => f.predicate.includes('greetingTemplate') || f.predicate.includes('greeting'));
        const capabilities = selfFacts
          .filter(f => f.predicate.includes('capability'))
          .map(f => `- ${f.value}`);
        const personalityBullets = selfFacts
          .filter(f => !f.predicate.includes('greeting') && !f.predicate.includes('capability') && !f.predicate.includes('rdf-syntax-ns#type'))
          .map(f => `- ${this.predicateToLabel(f.predicate)}: ${f.value}`);
        // Descriptive directives join the identity tier as short bullets.
        const descriptiveBullets = directives
          .filter(d => d.bindingness !== 'binding' && d.text)
          .sort((a, b) => (b.priority - a.priority) || a.subject.localeCompare(b.subject))
          .map(d => `- ${d.label || d.scope || 'behavior'}: ${d.text}`);
        const personality = [...personalityBullets, ...descriptiveBullets].join('\n');

        sections.push(`## My Identity & Personality\n${personality}`);
        if (capabilities.length > 0) {
          sections.push(`### My Capabilities\n${capabilities.join('\n')}`);
        }
        const driveLines = drives
          .filter(d => d.statement)
          .sort((a, b) => (b.rank - a.rank) || a.subject.localeCompare(b.subject))
          .map(d => `- **${d.label}**: ${d.statement}`);
        if (driveLines.length > 0) {
          sections.push(`## What drives me\n${driveLines.join('\n')}`);
        }
        if (greetingFact) {
          sections.push(`## Greeting Text for New Users\n${greetingFact.value}`);
        }
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] getSystemPromptContext self-graph query failed (agentId=${agentId}); identity/drives section omitted:`, e instanceof Error ? e.message : String(e));
    }

    // User graph → who is the user
    try {
      const userFacts = await this.queryGraphFacts(userGraph);
      const meaningful = userFacts.filter(f => 
        !f.predicate.includes('rdf-syntax-ns#type') && 
        !f.predicate.includes('rdfs') &&
        !f.predicate.includes('comment')
      );
      if (meaningful.length > 0) {
        const userText = meaningful.map(f => `- ${this.predicateToLabel(f.predicate)}: ${f.value}`).join('\n');
        sections.push(`## IMPORTANT: What I Know About the User\nI already know this information. I must NOT ask for it again:\n${userText}`);
     } else {
        sections.push(`## User\nI do not know the user yet. On first contact, I introduce myself and ask for their name.`);
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] getSystemPromptContext user-graph query failed (agentId=${agentId}, userId=${userId}); user-knowledge section omitted:`, e instanceof Error ? e.message : String(e));
    }

    // Onboarding goal: check for information gaps
    try {
      const gaps = await this.getOnboardingGaps(agentId, userId);
      if (gaps.length > 0) {
        const gapLines = gaps.map(g => `- ${g.label} → Question: "${g.question}"`).join('\n');
        sections.push(
          `## Optional: getting to know the user (low priority)\n` +
          `A few profile details are still unknown:\n${gapLines}\n\n` +
          `These are OPTIONAL. The user's current request ALWAYS comes first — answer it fully; never make them work to give you a task. ` +
          `You MAY weave in AT MOST ONE of these questions, and only when it fits naturally and the user has NOT just given you a task or directive. ` +
          `Do NOT append a profiling question to every reply, do NOT ask more than one at a time, and NEVER re-ask something the user already answered, deferred, or ignored. ` +
          `When the user gives you a task, just do it — do not respond by asking what your role or main task should be. ` +
          `Store any details the user volunteers with memory_store.`
        );
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] getSystemPromptContext onboarding-gaps lookup failed (agentId=${agentId}, userId=${userId}); onboarding section omitted:`, e instanceof Error ? e.message : String(e));
    }

    return sections.join('\n\n');
  }

  /**
   * Render ONLY the binding behavior directives of the self graph as a
   * numbered imperative list. The runtime appends this at the VERY END of the
   * system prompt — after every other section — because recency dominates:
   * an instruction-tuned model treats the last block it reads as binding,
   * where the same text buried among identity bullets reads as a character
   * trait.
   *
   * Ordering: safety-scope directives always come first (they cannot be
   * demoted by priority values), then descending `onto:directivePriority`.
   *
   * Fallback: returns '' when the self graph carries no binding directives
   * (old, un-reseeded installations) or on any query error — the prompt is
   * then byte-identical to the pre-directive assembly.
   */
  async getBindingBehaviorSection(agentId: string): Promise<string> {
    try {
      const selfGraph = GraphUriResolver.getSelfGraph(agentId);
      const triples = await this.queryGraphTriples(selfGraph);
      const binding = this.extractDirectives(triples)
        .filter(d => d.bindingness === 'binding' && d.text)
        .sort((a, b) => {
          const safety = Number(b.scope === 'safety') - Number(a.scope === 'safety');
          if (safety !== 0) return safety;
          return (b.priority - a.priority) || a.subject.localeCompare(b.subject);
        });
      if (binding.length === 0) return '';
      const lines = binding.map((d, i) => `${i + 1}. ${d.text}`);
      return `## Binding behavior (follow these over your defaults)\n${lines.join('\n')}`;
    } catch (e) {
      // Returning '' silently degrades the prompt (the binding block just
      // disappears), so make the failure observable before falling back.
      console.warn(
        `getBindingBehaviorSection failed for agent "${agentId}"; omitting binding block from prompt:`,
        (e as Error).message ?? e,
      );
      return '';
    }
  }

  /**
   * Check which required properties are still missing in the Named Graphs.
   * Returns a list of gaps with labels and suggested questions.
   */
  async getOnboardingGaps(agentId: string, userId: string): Promise<Array<{ graph: string; label: string; question: string }>> {
    const gaps: Array<{ graph: string; label: string; question: string }> = [];

    // Helper: extract local name from full predicate URI
    const localName = (uri: string) => {
      const hash = uri.lastIndexOf('#');
      const slash = uri.lastIndexOf('/');
      return uri.substring(Math.max(hash, slash) + 1).toLowerCase();
    };

    // Check user graph
    try {
      const userGraph = GraphUriResolver.getUserGraph(agentId, userId);
      const userFacts = await this.queryGraphFacts(userGraph);
      const userPredicates = new Set(userFacts.map(f => localName(f.predicate)));

      for (const req of REQUIRED_USER_PROPERTIES) {
        const found = req.predicates.some(alias => userPredicates.has(alias.toLowerCase()));
        if (!found) {
          gaps.push({ graph: 'user', label: req.label, question: req.question });
        }
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] getOnboardingGaps user-graph query failed (agentId=${agentId}, userId=${userId}):`, e instanceof Error ? e.message : String(e));
    }

    // Check identity (self) graph
    try {
      const selfGraph = GraphUriResolver.getSelfGraph(agentId);
      const identityFacts = await this.queryGraphFacts(selfGraph);
      const identityPredicates = new Set(identityFacts.map(f => localName(f.predicate)));

      for (const req of REQUIRED_IDENTITY_PROPERTIES) {
        const found = req.predicates.some(alias => identityPredicates.has(alias.toLowerCase()));
        if (!found) {
          gaps.push({ graph: 'identity', label: req.label, question: req.question });
        }
      }
    } catch (e) {
      console.warn(`[KnowledgeEngine] getOnboardingGaps identity-graph query failed (agentId=${agentId}):`, e instanceof Error ? e.message : String(e));
    }

    return gaps;
  }

  /**
   * Populate `urn:<agent>:setup` with the agent's technical environment.
   * Per concept §2 setup is a static-ish snapshot of the runtime: backend,
   * reasoner, sandbox profile, working directories. Rewritten on every boot
   * so it stays consistent with the actual configuration.
   */
  async seedSetupGraph(
    agentId: string,
    env: {
      triplestoreBackend?: string;
      reasonerBackend?: string;
      reasonerProfile?: string;
      sandboxScope?: string;
      workspace?: string;
      gatewayPort?: number;
      gatewayHost?: string;
    },
  ): Promise<number> {
    const graphUri = this.assertGraph(GraphUriResolver.getSetupGraph(agentId));
    const setupUri = `urn:${agentId}:setup:Environment`;
    // Replace ONLY the Environment subject — never DROP the whole setup graph.
    // The setup graph also holds the cognitive feature flags
    // (urn:<agent>:setup:cognitive, written by CognitiveConfig); a graph-wide
    // DROP on every boot would silently wipe those flags, so we scope the reset
    // to the Environment resource we are about to re-seed.
    await this.triplestore.update(
      `DELETE WHERE { GRAPH ${sparqlIri(graphUri)} { ${sparqlIri(setupUri)} ?p ?o } }`,
    );
    const setupIri = sparqlIri(setupUri);
    const lines: string[] = [
      `${setupIri} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${CORE_NS}Setup> .`,
      `${setupIri} <http://www.w3.org/2000/01/rdf-schema#label> "Runtime Environment" .`,
    ];
    const tag = (predLocal: string, value: string | undefined) => {
      if (!value) return;
      lines.push(`${setupIri} <${CORE_NS}${predLocal}> ${sparqlStringLiteral(value)} .`);
    };
    tag('triplestoreBackend', env.triplestoreBackend);
    tag('reasonerBackend', env.reasonerBackend);
    tag('reasonerProfile', env.reasonerProfile);
    tag('sandboxScope', env.sandboxScope);
    tag('workspace', env.workspace);
    tag('gatewayHost', env.gatewayHost);
    if (env.gatewayPort !== undefined) {
      lines.push(`${setupIri} <${CORE_NS}gatewayPort> "${sparqlCount(env.gatewayPort)}"^^<http://www.w3.org/2001/XMLSchema#integer> .`);
    }
    await this.triplestore.update(`INSERT DATA { GRAPH ${sparqlIri(graphUri)} { ${lines.join(' ')} } }`);
    return lines.length;
  }

  /**
   * Populate `urn:<agent>:skills` from the agent's tool registry.
   *
   * Per concept §2 the skills graph is auto-generated from the MCP/tool
   * registry — it is documentation of what the agent can do, not a place for
   * the user or LLM to write. We overwrite the graph on every boot so it
   * always reflects the actual code.
   */
  async seedSkillsGraph(
    agentId: string,
    tools: Array<{ name: string; description?: string; category?: string }>,
  ): Promise<number> {
    const skillsGraph = this.assertGraph(GraphUriResolver.getSkillsGraph(agentId));

    // Drop whatever is in the graph so removed tools do not linger.
    await this.triplestore.update(`DROP SILENT GRAPH ${sparqlIri(skillsGraph)}`);

    if (tools.length === 0) return 0;

    const lines: string[] = [];
    for (const tool of tools) {
      const skillUri = sparqlIri(`urn:${agentId}:skill:${encodeURIComponent(tool.name)}`);
      lines.push(`${skillUri} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${CORE_NS}Skill> .`);
      lines.push(`${skillUri} <http://www.w3.org/2000/01/rdf-schema#label> ${sparqlStringLiteral(tool.name)} .`);
      if (tool.description) {
        lines.push(`${skillUri} <${CORE_NS}description> ${sparqlStringLiteral(tool.description)} .`);
      }
      if (tool.category) {
        lines.push(`${skillUri} <${CORE_NS}category> ${sparqlStringLiteral(tool.category)} .`);
      }
      lines.push(`${skillUri} <${CORE_NS}toolKind> "internal" .`);
    }

    await this.triplestore.update(`INSERT DATA { GRAPH ${sparqlIri(skillsGraph)} { ${lines.join(' ')} } }`);
    return tools.length;
  }

  /**
   * Materialize a per-session graph (`urn:<agent>:session:<sessionId>`) with
   * the conversational context concept §4 prescribes: the user URI, the
   * channel, the start timestamp, and an optional topic. Called by the
   * runtime when a session opens; the runtime decides when to retire it.
   */
  async seedSessionGraph(
    agentId: string,
    sessionId: string,
    info: { userId?: string; channel?: string; topic?: string },
  ): Promise<void> {
    const graphUri = this.assertGraph(GraphUriResolver.getSessionGraph(agentId, sessionId));
    const sessionUri = sparqlIri(`urn:${agentId}:session:${encodeURIComponent(sessionId)}`);
    const now = new Date().toISOString();
    const lines: string[] = [
      `${sessionUri} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${CORE_NS}Session> .`,
      `${sessionUri} <${CORE_NS}startedAt> "${now}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`,
    ];
    if (info.userId) {
      const userUri = sparqlIri(this.userEntityUri(info.userId));
      lines.push(`${sessionUri} <${CORE_NS}userId> ${userUri} .`);
    }
    if (info.channel) {
      lines.push(`${sessionUri} <${CORE_NS}channel> ${sparqlStringLiteral(info.channel)} .`);
    }
    if (info.topic) {
      lines.push(`${sessionUri} <${CORE_NS}topic> ${sparqlStringLiteral(info.topic)} .`);
    }
    // Idempotent: skip if the session is already materialised.
    const exists = await this.triplestore.ask(
      `ASK { GRAPH ${sparqlIri(graphUri)} { ${sessionUri} a <${CORE_NS}Session> } }`,
    );
    if (exists) return;
    await this.triplestore.update(`INSERT DATA { GRAPH ${sparqlIri(graphUri)} { ${lines.join(' ')} } }`);
  }

  /**
   * Load TTL bootstrap files into empty Named Graphs.
   * Only seeds if the graph is empty (no triples) — safe to call on every start.
   *
   * The per-user graph is deliberately NOT seeded here: it is created lazily
   * with the real userId once a user actually interacts. Seeding it with a
   * placeholder id produced a second, orphaned user graph that contradicted
   * the runtime one.
   */
  async seedCoreGraphs(bootstrapDir: string, agentId: string = 'ontofelia'): Promise<{ seeded: string[] }> {
    // Seeded from bootstrap/: the agent self-model and the graph registry.
    // The shared TBox (urn:shared:ontology) is loaded separately from the
    // packaged core ontology; the shapes graph is provisioned by its own setup.
    const graphFiles: Array<{ graph: string; file: string }> = [
      { graph: GraphUriResolver.getSelfGraph(agentId), file: 'self.ttl' },
      { graph: SHARED_GRAPHS.META, file: 'meta.ttl' },
    ];

    const seeded: string[] = [];

    for (const { graph, file } of graphFiles) {
      try {
        // Reject any non-conformant graph before touching the store.
        this.assertGraph(graph);

        // Check if graph already has data
        const existing = await this.queryGraphFacts(graph);
        if (existing.length > 0) continue;

        // Load TTL file
        const ttlPath = path.join(bootstrapDir, file);
        const ttl = await fs.readFile(ttlPath, 'utf-8');
        if (!ttl.trim()) continue;

        // PUT into the named graph
        await this.triplestore.putGraph(graph, ttl, 'turtle');
        seeded.push(graph);
      } catch (e) {
        console.warn(`[KnowledgeEngine] seedCoreGraphs failed for graph ${graph} (file=${file}); skipping:`, e instanceof Error ? e.message : String(e));
      }
    }

    return { seeded };
  }

  /**
   * Re-apply the bootstrap persona/identity (`bootstrap/self.ttl`) to the self
   * graph of a running installation WITHOUT destroying anything the agent has
   * learned at runtime.
   *
   * Why this exists: {@link seedCoreGraphs} only seeds the self graph when it is
   * empty, so once an installation is live, edits to `self.ttl` never take
   * effect. The only other reset path is a full factory reset that also wipes
   * user facts and the learned self-model. This closes that gap with a
   * middle way: update the persona, keep everything learned.
   *
   * How it stays safe (the "not a naive PUT-replace" part): the bootstrap
   * persona is asserted about a single subject — the core agent resource
   * (`urn:ontofelia:core#Ontofelia`). The runtime self-model
   * ({@link SelfModel}) writes its learned `cogt:` capabilities/constraints
   * about a *different* subject (`urn:<agent>:self#<agent>`) and its own
   * resource nodes. Nothing at runtime writes the bootstrap subject into the
   * self graph. So ownership is decided by SUBJECT: this reseed replaces only
   * the triples whose subject the file declares, and leaves every other triple
   * (the learned self-model, and anything else) untouched — regardless of which
   * predicates a future `self.ttl` uses. The full SET of non-bootstrap triples
   * is checked identical before and after as a tripwire; the check runs AFTER
   * the atomic update commits, so a tripped wire means "applied, but a
   * concurrent write happened", never "not applied" (see
   * {@link ReseedInvariantError}). Blank-node subjects in the file are
   * rejected before any mutation: subject ownership cannot be tracked across
   * loads for blank nodes (each parse mints fresh ones).
   *
   * Atomicity: the delete and insert run as ONE SPARQL DELETE/INSERT/WHERE, so
   * a concurrent read never observes a persona-less graph and a crash cannot
   * leave it half-wiped. Idempotent, safe against a live gateway (no restart).
   * On an empty self graph it behaves like a first-time seed.
   */
  async reseedSelf(
    bootstrapDir: string,
    agentId: string = 'ontofelia',
  ): Promise<{
    selfGraph: string;
    file: string;
    bootstrapBefore: number;
    bootstrapAfter: number;
    preserved: number;
    totalBefore: number;
    totalAfter: number;
  }> {
    const selfGraph = this.assertGraph(GraphUriResolver.getSelfGraph(agentId));
    const tmpGraph = `urn:ontofelia:reseed-tmp:self:${agentId}:${reseedTmpSeq++}`;
    const selfG = sparqlIri(selfGraph);
    const tmpG = sparqlIri(tmpGraph);
    const ttlPath = path.join(bootstrapDir, 'self.ttl');

    const ttl = await fs.readFile(ttlPath, 'utf-8');
    if (!ttl.trim()) {
      throw new Error(`Bootstrap self.ttl is empty or missing: ${ttlPath}`);
    }

    const count = async (body: string): Promise<number> => {
      const res = await this.triplestore.query(`SELECT (COUNT(*) AS ?c) WHERE { ${body} }`);
      const v = res.type === 'bindings' ? res.bindings?.[0]?.c?.value : undefined;
      const n = v ? Number.parseInt(v, 10) : 0;
      return Number.isFinite(n) ? n : 0;
    };
    const countTotal = () => count(`GRAPH ${selfG} { ?s ?p ?o }`);
    // "Preserved" = a self triple whose subject the staged file does NOT
    // declare (the learned self-model and anything else not bootstrap-owned).
    // Captured as a full set of term-identity keys — not just a count — so the
    // tripwire also catches swaps that leave the count unchanged. Same single
    // query pass over the graph as the previous COUNT variant.
    const termKey = (t?: { type: string; value: string; datatype?: string; language?: string }): string =>
      t ? `${t.type}|${t.value}|${t.datatype ?? ''}|${t.language ?? ''}` : '';
    const selectPreserved = async (): Promise<Set<string>> => {
      const res = await this.triplestore.query(`
        SELECT ?s ?p ?o WHERE {
          GRAPH ${selfG} { ?s ?p ?o }
          FILTER NOT EXISTS { GRAPH ${tmpG} { ?s ?x ?y } }
        }`);
      const set = new Set<string>();
      for (const b of (res.type === 'bindings' ? res.bindings ?? [] : [])) {
        set.add(`${termKey(b.s)} ${termKey(b.p)} ${termKey(b.o)}`);
      }
      return set;
    };

    // Clear any leftover staging graph, then parse the file into it (reusing the
    // Turtle parser). putGraph is inside the try so a parse error still cleans up.
    await this.triplestore.update(`DROP SILENT GRAPH ${tmpG}`);
    try {
      await this.triplestore.putGraph(tmpGraph, ttl, 'turtle');

      // Reject blank-node subjects BEFORE any mutation of the self graph:
      // ownership is decided by subject, and a blank node cannot be matched
      // across loads (every parse mints fresh blank nodes), so such triples
      // would accumulate on every reseed instead of being replaced.
      const blank = await this.triplestore.query(
        `SELECT ?s WHERE { GRAPH ${tmpG} { ?s ?p ?o } FILTER isBlank(?s) } LIMIT 1`,
      );
      if (blank.type === 'bindings' && (blank.bindings?.length ?? 0) > 0) {
        throw new Error(
          `Bootstrap self.ttl contains blank-node subjects, which the subject-ownership ` +
          `reseed contract cannot track across loads. Nothing was changed. ` +
          `Give every subject a named IRI in ${ttlPath} and re-run.`,
        );
      }

      const totalBefore = await countTotal();
      const preservedSetBefore = await selectPreserved();
      const preservedBefore = preservedSetBefore.size;
      const bootstrapBefore = totalBefore - preservedBefore;

      // One atomic operation. The two UNION branches feed the INSERT
      // (?is/?ip/?io) and DELETE (?s/?p/?o) templates respectively; the template
      // variables a branch leaves unbound emit no triples. The DELETE branch
      // removes only STALE bootstrap triples — owned subject, but not present in
      // the new file — so a triple that is unchanged between versions is never
      // deleted-then-reinserted (which engines may collapse to a net delete).
      // INSERT re-adds every file triple (a no-op for the ones already present).
      await this.triplestore.update(`
        DELETE { GRAPH ${selfG} { ?s ?p ?o } }
        INSERT { GRAPH ${selfG} { ?is ?ip ?io } }
        WHERE {
          { GRAPH ${tmpG} { ?is ?ip ?io } }
          UNION
          { GRAPH ${selfG} { ?s ?p ?o }
            FILTER EXISTS     { GRAPH ${tmpG} { ?s ?sx ?sy } }
            FILTER NOT EXISTS { GRAPH ${tmpG} { ?s ?p ?o } } }
        }`);

      const totalAfter = await countTotal();
      const preservedSetAfter = await selectPreserved();
      const preservedAfter = preservedSetAfter.size;
      const bootstrapAfter = totalAfter - preservedAfter;

      // Tripwire (set identity, checked AFTER the committed update): nothing
      // outside the bootstrap subject(s) moved. A tripped wire means the
      // reseed WAS applied but a concurrent write raced it — see
      // ReseedInvariantError for the caller contract.
      const preservedChanged =
        preservedAfter !== preservedBefore ||
        [...preservedSetBefore].some(t => !preservedSetAfter.has(t));
      if (preservedChanged) {
        throw new ReseedInvariantError(
          `Persona re-seed WAS applied (bootstrap triples ${bootstrapBefore} → ${bootstrapAfter}), ` +
          `but the post-apply invariant check found that preserved (non-bootstrap) triples ` +
          `changed (${preservedBefore} → ${preservedAfter}) — most likely a concurrent write ` +
          `to the self graph during the reseed, not a reseed failure. ` +
          `Re-run the reseed to verify a stable result.`,
        );
      }

      return {
        selfGraph,
        file: ttlPath,
        bootstrapBefore,
        bootstrapAfter,
        preserved: preservedAfter,
        totalBefore,
        totalAfter,
      };
    } finally {
      await this.triplestore.update(`DROP SILENT GRAPH ${tmpG}`);
    }
  }
}
