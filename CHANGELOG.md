# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.2] - 2026-12-30

Security release. **Update if anyone other than the owner can talk to your agent.** Version 0.1.1 and
earlier are affected. It also reports a model server that does not answer.

### Security
- **Goal text can no longer open a section in the agent's instructions.** The label, success criterion and current step of a goal are now put into the prompt as one line each, without section headings. A leading sign (`-5 kg`, `> 100 visitors`) is kept. Before, a goal made from a conflicting fact copied the fact unchanged, so a line break and a fake heading in it looked like a part of the agent's own instructions. The same holds for the text that wakes the agent for a goal. Goals already stored are covered.
- **Quoted text:** a section heading split by a line break inside its brackets is now also removed from recalled facts, earlier messages and notes.
- **The name of a predicate a non-owner introduced stays private.** In 0.1.1 and earlier, when a person who is not the owner told the agent a fact with a predicate the agent did not know yet (for example `hasSecretIllness`), the fact was stored privately but the predicate's name was registered in the shared schema graph `urn:<agent>:schema`. Every user could read it there: through `memory_sparql`, `ontology_inspect`, the parser prompt and the HTTP SPARQL endpoint. Now a non-owner's new predicate is registered in that user's own graph `urn:<agent>:schema:user:<userId>`. Only that user can read it, and it is not exposed through the HTTP SPARQL endpoint. A predicate registered by the owner, or defined in the shared ontology, is still shared and is reused.

### Upgrading
- **Behaviour change for API clients:** `POST /api/chat` now answers `502` with `{ error, code, sessionId }` instead of `200` when no model answered (this also covers `autoFallback` on with every fallback failing). Successful replies are unchanged.
- **Names registered before the update stay in `urn:<agent>:schema`; nothing is cleaned up automatically.** To check, read that graph (`GET /api/knowledge/graphs` lists it) and look for predicate names that only a non-owner could have introduced.

### Fixed
- **An unreachable model server is now reported.** With `provider.autoFallback: false`, a failed model call (server down, timeout, HTTP error, empty reply) used to give an empty reply. Chat now shows a readable notice naming the model and a short cause, and no other model is called.

## [0.1.1] - 2026-12-26

Security release. **Update if anyone other than the owner can talk to your agent**: an approved
Telegram or Discord user, a webhook or a paired device. Version 0.1.0 and earlier are affected.

### Security
- **What a non-owner says stays private.** In 0.1.0 a fact about someone else or about the world, told by a person who is not the owner, could be stored in the shared worldview. There every user of the agent could be shown it, and for a property with a single value it replaced what the owner had said. This happened when the model marked the fact as stated by the user. Now every fact from a non-owner goes into that person's own graph, whatever its declared source and whichever way it arrives (parser, `memory_store`, ingestion, consolidation). A non-owner without a user id, or with the owner's id, is refused.
- **Only the owner may delete shared knowledge.** In 0.1.0 `memory_retract` let any user delete facts from the worldview. For everyone but the owner the tool is now limited to, and defaults to, their own graph.

### Upgrading
- **Behaviour change:** the agent no longer learns shared knowledge from non-owners. Webhooks, paired devices and everyone on Discord count as non-owners too, even when it is the owner who writes there.
- **Telegram without `channels.telegram.ownerId` is not protected by this release:** every approved account is then treated as the owner. Set `ownerId`, see `docs/channels.md`.
- **Facts stored before the update stay where they are; nothing is cleaned up automatically.** To look for them, read `GET /api/knowledge/graphs` with the gateway token. In the graph `urn:<agent>:claims`, take the claims whose `assertedInGraph` is `urn:<agent>:worldview` and look up each `sessionId` in the graph `urn:<agent>:session:<sessionId>`: its `userId` names the speaker, and the owner's ends in `user:owner`. A replaced value is still there with the status `superseded` and a `supersededBy` link. This does not cover claims whose session graph is missing, sessions shared by several people (only the first is named), or facts a non-owner deleted.
- To correct such a fact, the owner tells the agent to forget it and states the right value again.

### Fixed
- Storing the same fact twice now detects the duplicate (and records the re-assertion) when its subject or object is an existing entity found by its label; the duplicate check resolves both exactly like the first write.
- The semantic-memory, agent-runtime and tools tests run in a per-run temporary root that is always removed, so a test run no longer leaves directories in the system temp directory.

## [0.1.0] - 2026-12-10

First tagged release since the initial publication. Release binaries of the native reasoner
addon are now built and published by CI, so installing from a release no longer needs a local
Rust toolchain.

### Changed
- **Behaviour change: webhooks no longer get host tools by default.** A webhook turn now gets no host tool (`exec`, `fs_*`, `cron_manage`, `hostOnly` tools), not even with approval and not through the allow-list, exactly like a non-owner person in a chat: webhook text often comes from third parties and the answer goes back to the caller. An existing webhook that reads files or runs commands must be recreated or edited in `scheduler/webhooks.json` with `"allowHostTools": true`; new webhooks accept the field via `POST /api/webhooks` and `ontofelia webhooks create` (default off, must be a boolean). The flag is read only from the stored webhook definition, never from the request; anything but a literal `true` is off. Paired devices (nodes) are unchanged. See `docs/tools-and-security.md`, section "Who gets host tools".
- **Cognitive layer on by default for new installs.** A new install (self graph seeded in that boot, nothing else of the agent in the store) starts with every cognitive flag on except `flagRetention`, `flagInitiative` and `flagPreferenceConsolidation`. Upgrading changes nothing: an existing install keeps its flags and opts in with the owner command `/cog defaults apply` (`/cog defaults` shows the difference first). Rollback: `/cog flag <name> off` or `/cog cycle off`; nothing is deleted by turning it off. See `docs/cognitive-architecture/09-integration-and-migration.md` section 7.
- Fresh installs get always-on supervision again (cron watchdog plus `@reboot`); the watchdog prefers the systemd user unit and never restarts a gateway owned by another user.
- Documentation correctness pass: `cli.md`, `api.md` and `configuration.md` now match the code; the broken Docker deployment instructions were replaced by a pointer to the native install; an Updating section was added to the deployment guide.
- `ontofelia rebuild` runs `pnpm install --frozen-lockfile` first when dependencies changed, and stops without building or restarting if that install fails.
- Removed config keys and CLI flags that had no effect (`messages.*`, `routing.*`, `commands.*`, `session.scope`, `security.requireGuardian`, `onboard --install-daemon`, `gateway start --verbose`, `status --usage`). Existing config files that still contain the keys keep loading.
- Debug output on stdout (agent debug events, raw inbound Telegram updates) is now opt-in with `ONTOFELIA_AGENT_DEBUG=1`.
- The config writer keeps the file mode, symbolic links and the quote style of the existing file.
- `storeFact` persists the Oxigraph store once per fact instead of up to five times.
- All workspace packages carry one version; `@ontofelia/reasoner` moved from `1.0.0` to `0.1.0`. It is not published to a registry and is only consumed inside this workspace.
- The README now states that the evaluation pilot gave Ontofelia pre-parsed facts, so the LLM parser was not in the measured path.

### Fixed
- With the default (non-awaited) persist, a message arriving while the previous turn's episodes were still queued forked the episode `precededBy` chain; the inbound episode is now appended behind the queued writes, so a session keeps one linear chain.
- A closing cue ("passt", "stop") now closes the goal the previous turn worked on, not the newest goal when the previous turn continued an older one; after a restart it still closes the newest open goal.
- SIGTERM and SIGINT now flush every agent's queued cognitive writes before the triplestore stops, in `gateway start --foreground`, `gateway restart` and `gateway run` (which had no signal handler at all); the wait stays bounded.
- **Behaviour change: `/cog cycle off` now switches off the whole cognitive layer.** The help text always said so, but initiative cycles, button-choice episodes, the consolidation jobs (procedural, episodic, preference), retention, cleanup, the metacognitive scan, goal migration, the derived self-model, the goal tools (`arm_goal`, `update_goal_step`) and the audit episode of an owner notification kept writing with the cycle off. With the cycle off none of them writes any more; the `/cog` job commands answer "Nothing was written", and an initiative wake runs no cycle and no model call. The flags themselves, `/cog flag`, `/cog cycle` and `/cog defaults` stay writable, and `notify_owner` keeps delivering (only its audit episode stops); turning the cycle on again restores everything as the other flags were left. A scheduled job that used to run with the cycle off (for example the daily episodic consolidation) now stops with it.
- A goal that was blocked and is set active again with `update_goal_step` gets its wake job back immediately instead of staying silent until the next restart.
- The long-term goal that the cross-cycle scan creates for a chronic impasse now appears in the goal stack; goals already stored without an update time are read with their creation time.
- Literals derived by the reasoner now have their N-Triples escapes (`\"`, `\\`, `\n`, `\r`, `\uXXXX`) decoded, so a value with quotes, backslashes or line breaks reads back exactly as stored instead of gaining a second layer of escaping.
- The core ontology now declares the claim metadata terms the engine writes (`learnedAt`, `acceptedAt`, `confidence`, `confidenceLabel`, `sourceKind`, `ingestionRunId`, `sessionId`); they were written but undeclared. No derived triples change.
- A re-asserted user fact now returns the canonical user subject IRI (and the resolved predicate and object IRIs) of the first store instead of a freshly slugged one.
- **A procedural trace stored after a consolidation run is now counted.** A trace whose tool started before the consolidation watermark but which was written after the run (a cycle longer than the two minute lag) was skipped by every later run. Each trace now carries a "not yet consolidated" marker that the run counting it removes, so the next run counts it exactly once; traces written by earlier versions are still windowed by time. See `docs/cognitive-architecture/06-procedural-memory.md`, section 5.
- The retention sweep keeps the consolidation ledger episodes (`consolidation-promoted`, `consolidation-superseded`) in every tier; before, a sweep could erase a promotion's claim hash and a later preference shift no longer withdrew the old preference. See `docs/cognitive-architecture/05-episodic-memory.md` section 7.
- **A withdrawn preference whose `consolidation-superseded` episode was lost is released by a later run.** If that episode failed to write after a shift, the earlier preference stayed in the promotion ledger although its claim was withdrawn, so a later return of the user's choices to it was not promoted again and the newer preference stayed; the next run now writes the missing episode (or promotes the value again) and withdraws the newer one. A preference the user retracted by hand is still never released.
- **A preference shift interrupted part-way is completed by the next consolidation run.** When writing the new preference succeeded but its promotion episode or the withdrawal of the earlier preference failed, the next run skipped the new value as already promoted or present and both preferences stayed; it now writes the missing episode and withdraws the earlier one, and writes nothing on a repeated healthy run.
- **A partially imported vault note is imported again instead of being reported `unchanged`.** A note counts as unchanged only if its last completed import (every fact stored) had the same content hash; the first import after upgrading re-imports each note once, which stores nothing twice.
- **The vault export and import round trip keeps full predicate IRIs.** Two predicates with the same local name (`https://example.org/a#score`, `https://example.org/b#score`) no longer collapse into one frontmatter key: the export writes the short key only for a predicate the importer maps back to the same IRI (the engine's own namespace) and the full IRI otherwise, and a predicate whose local name is a reserved key is exported under its full IRI instead of being skipped. Notes written with short keys import as before.
- The default system prompt and the `memory_retract` description promise automatic supersession only for single-valued (functional) properties; a correction of a multi-valued property now stores the new fact and retracts the wrong value by its `object`.
- `memory_retract` no longer answers with a plain success when the lookup of the user's consolidated copy failed: the fact is still deleted, and the result now says the copy could not be checked, may remain, and that retracting again retries it.
- **The exec build lock now covers the directory a build really targets.** An install or build started with `pnpm --dir <repo>`, `npm --prefix <repo>`, `-C <repo>` or `cd <repo> && ...` from a parent directory is refused while another build runs in that repo, as a build started inside the repo already was; builds in unrelated repos stay independent.
- **The Telegram owner id is judged the same way everywhere.** The start-up warning and the `pairing` notes now treat a null, empty or whitespace-only `channels.telegram.ownerId` as unset, like the sender resolution does, so legacy mode always carries its warning and a malformed id never gets it.
- With the reasoning gate set, a superseding write (a new value for a functional property) now consults the gate before it runs the reasoner instead of always waiting for a reasoner run; the derivations of the old value may then remain until the next catch-up, which rebuilds the inferred graphs. See `docs/reasoning-gate.md`.
- New config and auth token files are created with mode 0600 regardless of the umask, and `saveConfig` writes atomically (temporary file, fsync, rename) like single-field updates; an existing config keeps its mode, and an older, more permissive `auth.json` is narrowed to 0600 on its next write.
- **A malformed `channels.telegram.ownerId` no longer makes every approved Telegram user the owner.** A configured but malformed owner id now fails closed: approved senders get their own identity without owner rights, proactive owner notifications find no target, and the gateway warns once. An unset owner id (missing, null or blank) still means legacy mode.
- **An approved ontology proposal now takes effect.** Approving a proposal, rolling back and starting the gateway load the active ontology version into the graph `urn:<agent>:ontology`; before, the version only existed as a file and no reader saw it, so a declared `owl:FunctionalProperty` never changed belief revision. The functional-property check, the label lookup, the parser context, conflict detection and `ontology_inspect` read the graph. See `docs/knowledge-graph-concept.md`.
- `ontology_propose` with `autoApprove` no longer approves for every caller: it takes the verified owner in a live conversation; for anyone else the proposal stays pending and the tool result says so.
- The Oxigraph adapter's `deleteGraph` no longer fails for a graph that does not exist.
- The boot log line for the cognitive defaults names every flag that stays off, taken from the list itself.
- `agentId: "default"` is resolved consistently, so CLI-created cron jobs reach a real agent.
- Plugins installed into `~/.ontofelia/plugins` are loaded (they stay untrusted: registered, not auto-executed).
- `daemon install` wrote a systemd unit that pointed at `dist/dist/index.js`.
- `exec` kills the whole process tree on timeout and honours long timeouts.
- Fresh Codex installs work: the ChatGPT account id is sent as a header and native builds are approved so `better-sqlite3` compiles.
- The reasoner loads its TTL in memory and runs inference asynchronously, so materialisation no longer blocks the event loop; literal objects are passed to the reasoner as literals, so a literal that looks like an IRI no longer loses its inference.
- Tool-timeout cancellation and type-aware entity matching.
- Concurrent build or install runs in one workspace are refused instead of overlapping.
- The model is told that corrections supersede earlier facts automatically; `memory_retract` stays for explicit forgetting, and it deletes only the evidence of the claims it removes.
- Best-effort failures in the knowledge engine and the semantic parser are logged instead of swallowed, and the parser uses the chat model and never sends an unknown model id.
- Errors thrown while streaming a model answer are handled like stream error events and fall back correctly.
- The knowledge store is never dropped without a non-empty backup.
- Reply images are uploaded for non-owners only from the workspace, a guardian approval request is shown only in the conversation that raised it, and an owner notification is never addressed to a non-owner.

### Added
- **Preference consolidation** (`flagPreferenceConsolidation`, off by default, not part of `/cog defaults`). A button choice a user repeated over the same alternatives (an inline-button offer and the same user's later press, Telegram) is promoted into that user's own graph as a `core:preference` fact, inside the daily `/cog consolidate-episodes` job. Needs 3 choices in 2 independent session/day groups, is blocked by a contradicting recent choice, a consistent later shift to another value withdraws the earlier preference for the same offer (belief revision, recorded as a `consolidation-superseded` episode), never touches the worldview or another user, and never counts Guardian approval buttons. See `docs/cognitive-architecture/05-episodic-memory.md` section 6.5.
- **Reasoning gate (off by default).** With the setup key `reasoning/asyncThreshold` set, `storeFact` skips the synchronous OWL materialization once the graphs the reasoner reads hold more triples than the threshold, logs the skip and marks the inferred graphs stale. A `reasoning.catchup` cron job (every five minutes, only does work when the marker is set) rebuilds the inferred graphs; `ontofelia reasoning catchup` and `POST /api/reasoning/catchup` run it now, `ontofelia reasoning gate` and `/api/reasoning/gate` show and set the threshold. Trade-off: inferred triples may be missing until the next catch-up. Without the setting nothing changes. See `docs/reasoning-gate.md`.
- `bench/inproc_bench.mjs` takes `--async-threshold=N`, times the catch-up and reports peak RSS.
- `/cog defaults` and `/cog defaults apply` (owner only).
- Soak metrics in `/cog health` (owner only): persist latency p50 and p95, graph sizes per family, impasse rate per 100 cycles, dumps per turn.
- **Governed autonomy (feature-flagged, off by default).** Behaviour directives and drives are typed individuals in the knowledge graph and render into a binding prompt block; an initiative runtime can run unattended cognitive cycles over the goal stack, limited to a restricted tool set enforced at execution time; owner notifications follow a graph-governed, auditable policy; `/goals` and `/initiative` make the agent's intentions inspectable.
- **Persona lifecycle.** A non-destructive self-graph re-seed from the bootstrap, a sharpened self-model and onboarding persona, and a `/reseed-persona` chat command: the persona can be updated without a factory reset, and learned facts survive.
- **Vault-LD import and export.** `ontofelia vault import` (dry run by default) reads an Obsidian-style notes folder into the knowledge graph; `ontofelia vault export <dir>` writes accepted vault claims back as notes, and the two round-trip. Routes: `/api/knowledge/vault-import` and `/api/knowledge/vault-export`.
- **Read-only SPARQL endpoint** with a closed allow-list of graphs (the shared vocabulary and, per agent, worldview, schema, inferred, self and skills). Graphs that hold any user's private data are never served.
- **Optional on-disk store.** The new `@ontofelia/disk-store` package is a native persistent RDF store behind a config switch; factory reset and the knowledge backup honour it.
- **Telegram liveness.** A typing indicator plus a throttled live status message with the cognitive phase and a growing tool checklist while a task runs. Telegram now has `channels.telegram.ownerId`: the owner keeps owner rights, other approved users get their own identity.
- **Local-first providers.** Real Ollama support and custom OpenAI-compatible endpoints; the onboarding crash with them is fixed.
- **Model selection.** Model ids are validated against the provider list, `/model` and the web UI settings panel keep an explicit "Set anyway" step for unlisted ids, and `/model` edits the config file without losing comments or formatting.
- `/api/status` reports semantic parser failure counters.
- `examples/`: copy-paste recipes that show provenance, truth maintenance and multi-valued facts against a live gateway.
- Issue templates and a roadmap that matches the work in progress.
- **CI-built reasoner binaries.** The N-API addon is compiled from source on Linux and Windows for every push, and a `v*` tag publishes a GitHub Release with the changelog section as notes and both binaries attached. See `docs/releasing.md`.

### Security
- Gateway authentication follows the matched route instead of the raw URL.
- Unauthenticated node pairing is bounded: one request per socket, at most 20 pending, 10-minute expiry, validated name and surfaces.
- Every value the knowledge engine writes into or reads back into SPARQL is validated; vault import refuses hostile values instead of aborting.
- A non-owner's facts stay out of the shared worldview unless the user stated them about others.
- Host tools (`exec`, `fs_*` and other host-only tools) are reserved for the owner on chat channels; on Telegram only the configured owner gets owner rights and guardian approval buttons.
- Patched vulnerable dependencies (fastify, sharp, `@fastify/static` 10, and overrides for undici, `@fastify/busboy`, fast-uri, find-my-way, qs).
- The Fuseki download is verified against a pinned SHA-512 before unpacking.
- Full-history secret scanning (gitleaks) runs as a CI gate.
- Broader dangerous-command heuristics with human-readable labels in the guardian.

## [0.0.1] - 2026-06-26

### Added
- **Release Readiness (REL-1..14):**
  - Added Apache-2.0 LICENSE, CODE_OF_CONDUCT, SECURITY, CI workflows, and issue/PR templates.
  - Improved install robustness by requiring Node >= 20, rewriting the onboard/gateway quickstart, and adding `.env.example`.
  - Added runtime smoke tests.
  - Added privacy graph-isolation regression tests.
- **Guardian / Telegram approval:**
  - Dangerous tools now route to a human-in-the-loop approval flow instead of hard-deny.
  - Added Telegram Approve/Deny inline buttons.
  - Added "Approve all for this task" session auto-approve feature.

### Changed
- **Agent Autonomy:**
  - Raised `MAX_TOOL_ROUNDS` to 100 to allow multi-step tasks to complete in one turn.

### Fixed
- **Correctness Fixes:**
  - Truth-maintenance now respects `owl:FunctionalProperty`, preserving multi-valued facts.
  - Owner-to-person entity resolution correctly uses `owl:sameAs`.
- **Guardian / Telegram approval:**
  - Fixed callback handler registration via adapter.
  - Fixed `exec` tool current working directory default.
- **Agent Autonomy:**
  - Enforced "act, don't announce" behavior in system prompt.

### Security
- **Release Readiness (REL-1..14):**
  - Anonymized PII, scrubbed internal references, and updated `.gitignore` for public release.
