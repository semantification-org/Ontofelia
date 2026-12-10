# 06 · Procedural memory

> **Scope:** what the agent has *done*, what *worked*, and how that informs
> the next action selection. Distinguishes raw tool catalog from learned
> tool-use patterns.

---

## 1. Procedural memory in three layers

```
   Skills (capabilities)         ← what tools EXIST       (urn:<agent>:skills, existing)
                                                          ────────────────────────
   Skill summaries (aggregated)  ← what kind of tool-use  (urn:<agent>:cog:procedural)
                                    has worked, by goal
                                    type
   Skill traces (raw records)    ← every individual call  (urn:<agent>:cog:procedural)
                                    with timing + result
```

Layer 1 — the skills graph — already exists; tools register themselves
there. The cognitive layer adds layers 2 and 3 and **uses** them when goal
management picks an approach.

---

## 2. Skill trace — one record per tool execution

Written by Phase 5 (execution) for every tool call, success **or** failure.

```turtle
PREFIX cogt: <urn:shared:ontology#cog/>

cog:trace:4f2a9c1e a cogt:SkillTrace ;
    cogt:traceId        "tr_2026-05-31T18-12-00-412Z_4f2a9c1e" ;
    cogt:toolName       "fs_read" ;                          # required
    cogt:toolArgsHash   "sha256:1f3a..." ;                   # required, content-addressed
    cogt:toolArgsBrief  "path=/root/Ontofelia/README.md" ;   # short, human readable
    cogt:executedAt     "2026-05-31T18:12:00.412Z"^^xsd:dateTime ;
    cogt:durationMs     147 ;
    cogt:outcome        "success" ;                          # success | error | partial
    cogt:errorClass     "" ;                                 # filled iff error
    cogt:cycleId        "cyc-0001" ;
    cogt:sessionId      "sess_2026-05-31_18-04" ;
    cogt:forGoal        cog:goal:c9a1e5d2 ;
    cogt:forGoalType    "urn:shared:ontology#cog/WriteConceptDoc" ;   # plain literal holding the goal type's IRI
    cogt:sequencePos    2 ;                                  # this is the 2nd tool in this cycle
    cogt:sequenceLen    7 ;                                  # cycle ended up using 7 tools
    cogt:previousTrace  cog:trace:b7d30a58 ;
    cogt:userSatisfied  true ;                               # back-filled from the next message of the same user
    cogt:satisfactionWeight "0.3000"^^xsd:decimal ;          # written with userSatisfied; how much the signal counts
    cogt:forUser        "alice" ;                            # cognitive user key of the turn's sender
    cogt:agentId        "ontofelia" .
```

### 2.1 What "user satisfied" means

A weak feedback signal, derived heuristically (cannot be perfect, but
"better than nothing" is the point):

| Signal | `userSatisfied` |
|---|---|
| User said "thanks" / "perfect" / "great" in the next turn | `true` |
| User said "no" / "wrong" / "stop" / immediate correction | `false` |
| User asked a follow-up question that depends on this answer | `true` (weak) |
| User changed topic abruptly | unknown (null) |
| No further user response within session | unknown (null) |

Captured retroactively at end of *next* user turn, so each trace's
`userSatisfied` is **back-filled** during Phase 1 of the next cycle.

### 2.2 Why traces never delete on failure

Failed traces are at least as informative as successes:

> "Last time I tried `fs_write` with a relative path it failed; let me
> normalise first."

So failures stay in `cog:procedural` and are read by goal management when
re-attempting similar work.

---

## 3. Skill summary — aggregated stats per (tool, goal-type)

Maintained by the background consolidation job (§5). One row per
`(toolName, forGoalType)` pair.

```turtle
PREFIX cogt: <urn:shared:ontology#cog/>

cog:skill:fs_read:writeconceptdoc a cogt:Skill ;
    cogt:toolName        "fs_read" ;
    cogt:forGoalType     "urn:shared:ontology#cog/WriteConceptDoc" ;
    cogt:successCount    42 ;
    cogt:failureCount    3 ;
    cogt:partialCount    1 ;
    cogt:meanDurationMs  93 ;
    cogt:p95DurationMs   180 ;
    cogt:lastUsedAt      "2026-05-31T18:12:00Z"^^xsd:dateTime ;
    cogt:successRate     "0.93"^^xsd:decimal ;
    cogt:satisfactionRate "0.88"^^xsd:decimal ;          # of successCount, share with userSatisfied = true
    cogt:hasTrace        cog:trace:4f2a9c1e,
                         cog:trace:b7d30a58 ;
    cogt:typicalArgPattern "path=/root/Ontofelia/{*}.md" .
```

### 3.1 Sequence skills

Some skills are about a *sequence* of tools, not a single one. For these:

```turtle
cog:seqskill:codeanalysisgoal:fs_list_fs_read_fs_read a cogt:SequenceSkill ;
    cogt:label           "explore_repo" ;
    cogt:forGoalType     "urn:shared:ontology#cog/CodeAnalysisGoal" ;
    cogt:hasStep         cog:seqskill:codeanalysisgoal:fs_list_fs_read_fs_read:step:1 ,
                         cog:seqskill:codeanalysisgoal:fs_list_fs_read_fs_read:step:2 ,
                         cog:seqskill:codeanalysisgoal:fs_list_fs_read_fs_read:step:3 ;
    cogt:successCount    7 .

cog:seqskill:codeanalysisgoal:fs_list_fs_read_fs_read:step:1
    cogt:stepIndex 1 ; cogt:toolName "fs_list" .
cog:seqskill:codeanalysisgoal:fs_list_fs_read_fs_read:step:2
    cogt:stepIndex 2 ; cogt:toolName "fs_read" .
cog:seqskill:codeanalysisgoal:fs_list_fs_read_fs_read:step:3
    cogt:stepIndex 3 ; cogt:toolName "fs_read" .
```

As built, the steps are IRI resources (`<skill IRI>:step:<n>`) that carry
`stepIndex` and `toolName` only; `cogt:notes` is not written. A sequence skill
carries `successCount`, `failureCount`, `successRate`, `satisfactionRate` and
`agentId`; `meanDurationMs` and `lastUsedAt` are not written for it (only for
single-tool skills).

Sequence skills are first-class because action selection should sometimes
choose a *sequence template* rather than a single next tool. (See §6.)

---

## 4. Procedural retrieval in goal management

In Phase 3 (goal management), the goal stack looks up:

> "For goal-type T, what is the highest-satisfaction skill I have, and how
> well does it work?"

```sparql
PREFIX cogt: <urn:shared:ontology#cog/>
SELECT ?skill ?tool ?successRate ?satRate ?meanMs WHERE {
  GRAPH <urn:ontofelia:cog:procedural> {
    ?skill a cogt:Skill ;
           cogt:forGoalType      "urn:shared:ontology#cog/WriteConceptDoc" ;
           cogt:toolName         ?tool ;
           cogt:successRate      ?successRate ;
           cogt:satisfactionRate ?satRate ;
           cogt:meanDurationMs   ?meanMs .
    FILTER(?successRate >= 0.7)
  }
}
ORDER BY DESC(?satRate * ?successRate) DESC(?successRate)
LIMIT 5
```

The top-K skills are written into `cog:retrievalBuffer` (not `actionBuffer`
— they are *suggestions* for action selection, not commitments). They enter
the prompt as a section:

```
[Skills that worked before for this kind of goal]
• fs_read   — used 42×, 93% success, user satisfied 88%, ~93 ms avg
• fs_list   — used 18×, 100% success
• memory_store — used 27×, 100% success
```

The LLM then chooses. This is the "Common Model of Cognition" influence:
procedural memory **biases**, it does not **dictate**.

---

## 5. Consolidation — turning traces into skill summaries

Runs as a scheduled job (default every 6 hours, or after N=50 new traces,
whichever first).

The "new traces window" is not a pure time window. A scheduled run keeps a
`cogt:lastConsolidatedAt` watermark (its upper edge is held back by two minutes),
and every trace is written with a `cogt:awaitingConsolidation` marker that the run
counting it removes. A run counts the marked traces that started by its upper
edge, even when they lie behind the watermark because their cycle stored them
late, so each trace is counted once. Traces written before the marker existed
carry none and are counted by the time window only.

```
For each (toolName, forGoalType) pair in the new traces window:
  fetch existing Skill row (or create empty)
  successCount   += count(traces where outcome = success)
  failureCount   += count(traces where outcome = error)
  partialCount   += count(traces where outcome = partial)
  meanDurationMs  = running mean of durationMs
  p95DurationMs   = quantile(0.95, durationMs)
  successRate     = successCount / (successCount + failureCount + partialCount)
  satisfactionRate = count(userSatisfied=true) / successCount
  lastUsedAt      = max(executedAt)
  typicalArgPattern = generalise from cogt:toolArgsBrief by replacing
                      numeric/UUID/path-leaf with {*}
  link top-N traces as cogt:hasTrace (keep ring buffer of last 10)
```

### 5.1 Detecting sequence patterns

Within the same window, walk cycles where ≥ 2 tools were called:

```
For each cycle C:
  toolSeq = ordered list of (toolName, sequencePos) in C
  if toolSeq matches a known SequenceSkill template:
    increment that SequenceSkill's successCount
  else if toolSeq with goal-type T appears ≥ K (default 3) cycles in the
    last window:
    mint a new cogt:SequenceSkill template
```

Sequence detection is intentionally **conservative** — it only crystallises
patterns that have happened multiple times, to avoid memorising flukes.

---

## 6. Procedural memory and action selection

The integration with Phase 4 is loose by design:

1. Goal management surfaces the top skills/sequence skills into
   `cog:retrievalBuffer` (with `entryKind: "skill-suggestion"`).
2. Prompt assembly renders them as the `[Skills that worked]` block (§4).
3. The LLM tool loop runs as today; if it picks a suggested tool, that is
   logged as `cogt:proceduralAdherence true` in the trace; if it picks
   something else, `cogt:proceduralAdherence false`.

This adherence signal lets metacognition track *whether* procedural
suggestions help: high adherence + high satisfaction means the suggestions
are useful; low adherence + high satisfaction means the LLM is doing better
on its own and we should revisit the consolidation thresholds.

---

## 7. Read API (TypeScript sketch)

```typescript
// packages/semantic-memory/src/cognitive/ProceduralMemory.ts

export class ProceduralMemory {
  constructor(
    private triplestore: TriplestoreAdapter,
    private agentId: string,
  ) {}

  graphUri(): string {
    return GraphUriResolver.getCogProceduralGraph(this.agentId);
  }

  async recordTrace(t: TraceInput): Promise<TraceId> { /* ... */ }
  async backfillSatisfaction(traceId: TraceId, satisfied: boolean | null, weight?: number): Promise<void> { /* ... */ }

  async suggestSkills(forGoalType: string, k = 5): Promise<SkillSuggestion[]> { /* ... */ }
  async suggestSequenceSkills(forGoalType: string, k = 3): Promise<SequenceSkillSuggestion[]> { /* ... */ }

  async consolidate(window: { since: Date; until: Date }): Promise<ConsolidationReport> { /* ... */ }
}

export interface TraceInput {
  toolName: string;
  toolArgsHash: string;
  toolArgsBrief: string;     // human-readable, redact secrets
  executedAt: Date;
  durationMs: number;
  outcome: 'success' | 'error' | 'partial';
  errorClass?: string;
  forGoal?: string;          // goal URI
  forGoalType?: string;      // GoalType URI
  cycleId?: string;
  sessionId?: string;
  sequencePos: number;
  sequenceLen?: number;      // unknown until cycle end
  previousTrace?: string;
  proceduralAdherence?: boolean | null;  // null/absent: no suggestion was shown
  forUser?: string;          // cognitive user key of the turn's sender
  maskedArgs?: MaskedArgHash[];  // digests of masked arguments; written as cogt:maskedArg
}

export interface MaskedArgHash {
  path: string;              // sanitised argument path
  digest: string;            // hex digest of the raw value; the value itself is never stored
  scheme?: 'hmac-sha256' | 'sha256';
}

export interface SkillSuggestion {
  skillUri: string;
  toolName: string;
  successRate: number;
  satisfactionRate: number;
  meanDurationMs: number;
  typicalArgPattern?: string;
}
```

---

## 8. Privacy and procedural memory

Tool calls can include secrets in their args (tokens, paths to private
files). Two rules:

- **`toolArgsHash`** is computed *after* secret-masking, so different secret
  values for the same logical args do not look like different calls.
- **`toolArgsBrief`** is the human-readable form that ends up in retrieval;
  it is mandatorily redacted (`token=*****`, paths shortened to a base).
  The redaction map lives in `urn:<agent>:setup` (`cogt:argRedactionRules`).

This keeps procedural memory shareable for cross-session learning without
leaking credentials into a long-lived store.

---

## 9. What procedural memory does *not* store

- Whole tool outputs (they live in the cycle's WM and in the verbatim
  transcript; only summaries enter procedural traces).
- Code snippets the agent wrote (those go in episodic memory or, if
  re-usable, in `urn:<agent>:skills` as a custom skill).
- LLM-internal chain-of-thought (we have no reliable way to reify it and
  doing so would invite hallucinated rationalisations).

---

## 10. Worked example — repeated tool use becoming a skill

Suppose Ontofelia, over a week, executes goal-type `WriteConceptDoc` seven
times. Each time it follows roughly: `fs_list → fs_read*K → fs_write*M →
memory_store`. After the consolidation job runs:

```turtle
GRAPH <urn:ontofelia:cog:procedural> {
  cog:seqskill:writeconceptdoc:fs_list_fs_read_fs_write_memory_store a cogt:SequenceSkill ;
      cogt:label "concept_doc_writing" ;
      cogt:forGoalType  "urn:shared:ontology#cog/WriteConceptDoc" ;
      cogt:hasStep
        cog:seqskill:writeconceptdoc:fs_list_fs_read_fs_write_memory_store:step:1 ,
        cog:seqskill:writeconceptdoc:fs_list_fs_read_fs_write_memory_store:step:2 ,
        cog:seqskill:writeconceptdoc:fs_list_fs_read_fs_write_memory_store:step:3 ,
        cog:seqskill:writeconceptdoc:fs_list_fs_read_fs_write_memory_store:step:4 ;
      cogt:successCount    7 ;
      cogt:failureCount    0 ;
      cogt:successRate     "1.0"^^xsd:decimal ;
      cogt:satisfactionRate "0.86"^^xsd:decimal .

  # one resource per step, e.g.
  cog:seqskill:writeconceptdoc:fs_list_fs_read_fs_write_memory_store:step:1
      cogt:stepIndex 1 ; cogt:toolName "fs_list" .
  # ... steps 2 to 4 the same way: fs_read, fs_write, memory_store
}
```

Next time the agent picks up `cogt:WriteConceptDoc`, goal management
surfaces this SequenceSkill into the prompt, and the LLM tends to follow
it — closing the loop.

## 11. Completion rules (procedural flag on)

Everything here applies only with the procedural-memory flag on; with it off
there are no new reads or writes and the prompt is unchanged.

- **Suggestion filter.** A skill is suggested only with `successRate >= 0.7`
  over at least 3 recorded calls (the same floor sequence skills need). A
  learned sequence needs `successRate >= 0.7`. The `[Skills that worked ...]`
  block text itself is unchanged.
- **Adherence.** When the prompt of a turn showed suggestions, every traced
  call of the turn gets `cogt:proceduralAdherence` (true when its tool is one of
  the tools named by the shown suggestions) and the cycle gets one
  `cogt:AdherenceSummary` (`suggestedTools`, `tracedCalls`, `adheredCalls`,
  `adherenceRate`, `forUser`). With no suggestion shown neither is written.
- **Cumulative p95.** `cogt:p95DurationMs` is the exact nearest-rank p95 of a
  bounded window: the latest 200 measured durations of the skill (kept as
  `cogt:durationWindow`). Calls without a measured duration are left out.
- **Follow-up satisfaction.** The next message of the same user in the same
  session (and within 6 hours of the turn) is classified satisfied / dissatisfied
  / ambiguous; ambiguity writes nothing. Only that user's own, not yet judged
  traces of the previous cycle are updated, once, with `cogt:satisfactionWeight
  0.3`. The skill keeps `satisfiedWeight` and `dissatisfiedWeight`;
  `satisfactionRate = max(0, satisfiedWeight - dissatisfiedWeight) /
  successCount`. A signal without a weight counts as before (1 / 0).
  The classifier matches whole words (Unicode-aware, German and English),
  applies negation inside one clause ("not good", "nicht gut", "funktioniert
  nicht" are dissatisfied; "not bad", "nicht schlecht" are satisfied), and
  returns ambiguous for questions, contrast ("but", "aber") and long messages.
- **Argument redaction.** A trace stores argument keys only. Every argument the
  rules mask is stored as `cogt:maskedArg "<path>=hmac-sha256:<hex>"`: the
  HMAC-SHA256 of the value under a key that only this instance holds, so equality
  can be checked without keeping the value and a weak value (a short PIN) cannot
  be guessed from the stored text without the key. The key is 32 random bytes,
  generated once, in the file `arg-digest.key` of the agent's state directory
  (the parent of its sessions directory), mode 0600, created atomically (written
  to a private temporary file and linked to its name, so a concurrent creator
  never leaves a half-written key). It is never logged, printed, stored in the
  triplestore or passed in a command line. Without a key (no state directory, or
  the file cannot be read or created) no digest is stored, only the path of the
  masked argument. Values written before this change keep the form
  `<path>=sha256:<hex>`; the prefix names the scheme, two digests compare only
  within one scheme, and there is no migration. Built-in rules: keys matching
  `token|secret|passw|key|auth|cookie|credential` (at any depth), values that
  match a known credential shape, hex runs of 32+ characters, base64-like runs of
  40+, and `Bearer`/`Basic` credentials. The setup graph may add rules with one
  JSON literal `cogt:argRedactionRules` on the cognitive config subject:
  `{"keyPatterns": ["^pin$"], "valuePatterns": ["^[0-9]{16}$"]}`. Configured
  rules only add to the built-ins.
- **Retention.** Traces and adherence summaries older than 90 days are deleted
  by the daily `/cog cleanup` job (the existing cron). Skill and sequence-skill
  aggregates stay; only their ring-buffer link to a deleted trace goes.
- **Ownership.** Traces and adherence summaries carry `cogt:forUser`. The skill
  aggregates remain agent-wide by design (content-free: tool names, counts,
  timings), so suggestions are drawn from them for every user.

Continue with [`07-goals-and-attention.md`](07-goals-and-attention.md).
