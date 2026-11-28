# Changelog

## Unreleased

### Upgrading from 2.0.0

- **Running workflows keep working.** Every change below that alters the commands a workflow issues is gated by
  Temporal's `patched('chrono-forge-2.0.1')` (exported as `PATCH_2_0_1`). A run started on 2.0.0 replays and continues
  with 2.0.0's behaviour; its next continue-as-new, and every new run, gets 2.0.1's. Without the gate, a StatefulWorkflow
  whose `execute()` writes state failed replay with `TMPRL1100` and got stuck.
- **Never deploy or publish `main` between 54c289c and this release.** Those commits changed commands without the
  gate, so their runs carry no patch marker. 2.0.1 replays such runs the 2.0.0 way, and many fail with `TMPRL1100` and
  stay stuck. Terminate them, or reset them to their first workflow task, before running 2.0.1 workers.
- **Upgrade every worker on the task queue, and don't roll back.** Every run started on 2.0.1 records the
  `chrono-forge-2.0.1` patch marker, which a 2.0.0 worker can't replay. Once 2.0.1 has started runs, rolling back to
  2.0.0 leaves them stuck until you roll forward again. While old and new workers share a task queue, expect some
  workflow tasks to fail and be retried until only 2.0.1 workers remain.
- **Behaviour you may notice in new runs:**
  - The loop runs another pass at once when `execute()` leaves changes pending or a wake-up set
    (`pendingIteration`, `pendingUpdate`), instead of sleeping 2.5 s or dropping the wake-up. After
    `maxImmediatePasses` passes in a row (default 10) it yields with a short timer (`immediatePassYield`, default
    10 ms). An `execute()` that writes state on every pass therefore loops much faster than in 2.0.0, where each pass
    slept 2.5 s; its passes are now 10 at a time with a short timer between, so its history grows faster. Lower
    `maxImmediatePasses` for a large state (each pass re-diffs the whole state).
  - Setting `pendingIteration` inside `execute()` runs another pass, as documented (2.0.0 cleared it).
  - A memo-backed `@Property` written while `execute()` runs, including by a handler (a custom `@Signal`, an `@On`
    listener) that runs during one of its `await`s, no longer wakes the loop; the memo is saved when the pass ends. A
    write at any other time still wakes the loop, as does setting the property by its signal.
  - Queued state changes apply in dispatch order, in per-origin batches: each batch emits its own events and
    propagates on its own.
  - A sync dispatch (an `update` or `delete` signal, `setState`) and an `@Action`'s pre-processing apply everything
    queued, including writes that `execute()` or another running action made before an `await`. Those writes, with
    their events, child updates and subscriber signals, can now take effect mid-flight; in 2.0.0 they waited for the
    loop.
  - An `@Action` applies queued changes before it runs and doesn't wait for other actions. `execute()` doesn't start
    while any action runs; an action that arrives while `execute()` runs still overlaps it, as in 2.0.0. An action that
    ends while other actions still run applies its changes and returns at once; the loop runs `execute()` when the
    last one ends. The changes it applies then include writes `execute()` queued before an `await`, which take effect
    at that point.
  - `children.strict` uses `ALLOW_DUPLICATE_FAILED_ONLY` and attaches to children that are already running.

### Added

- `StatefulWorkflow`: `children: { strict: true }` (opt-in; planned as the default in 3.0). Managed children then default
  to `workflowIdReusePolicy` ALLOW_DUPLICATE_FAILED_ONLY, `parentClosePolicy` ABANDON and no retries, and a child
  cancelled from outside is not started again. A managed child that is already running, such as the previous run's
  child after the parent continued as new, is attached to with an external handle: updates, deletions (cancel),
  forwarded signals and the parent's cancel still reach it. An entity removed and added again gets a new child. A
  managed path's own settings still win.
- `Workflow`: `maxImmediatePasses` (default 10) and `immediatePassYield` (default 10 ms), see Changed.
- `ManagedPath<W>` / `ManagedPaths<W>`: the workflow type, so `processData` can declare `this` as the subclass
  (`processData(this: MyWorkflow, entity) { … }`) and use its members.
- `Workflow.setPropertyFromSignal(propertyKey, value)`: the setter behind `@Property({ set: true })` signals, for
  subclasses to extend.

### Changed

- `StatefulWorkflow`: when `execute()` leaves changes pending, the loop applies them in another pass at once instead of
  sleeping 2.5 s first. A state machine that writes one step per pass no longer waits about 8 s per task. A pass woken
  by a wake-up set while `execute()` ran (by `execute()` itself, or a signal) runs at once too. Both count toward
  `maxImmediatePasses`; after that many passes in a row the loop yields with a short timer. Every pass until then runs
  in one workflow task, which must finish within Temporal's deadlock timeout (5 s by default). The bound is a count,
  because workflow code can't measure time deterministically.
- `Workflow` (continue-as-new loop): the same immediate passes and guard.
- `StateManager.dispatch`: changes apply in the order they were dispatched; a sync dispatch no longer jumps ahead of
  changes already queued. Queued changes apply in per-origin batches: changes in a row from the same origin form one
  batch, applied in queue order, each with its own origins, per-entity events and propagation. A sync dispatch applies
  everything queued up to and including its own changes before it returns.
- `StatefulWorkflow`: an `@Action` sets its guard first, then applies queued changes (so it sees the start data in an
  update-with-start) without waiting for other running actions. The guard counts running actions. The loop waits for
  no running action and no state processing in one condition before it processes state, and again after processing
  until no action runs, before it starts `execute()`. An action that ends while other actions still run applies its
  changes and returns instead of waiting for the loop (which waits for them).
- `StatefulWorkflow`: the start `state` and `data` are still queued in `onSetup`, after subclass constructors and before
  any signal or update handler is bound. A signal or update that arrives with the start now applies on top of the start
  data (dispatch order, above) instead of having the start data merged over it. Managed paths are configured on first
  need, so changes from such a handler start their children too.
- `StatefulWorkflow`: writing a memo-backed `@Property` no longer sets `pendingIteration`; the loop saves the memo after
  every pass. Setting the property by its signal wakes the loop.

### Fixed

- `StatefulWorkflow` and `Workflow` loops: a wake-up (`pendingIteration`, `pendingUpdate`) is consumed right after the
  loop waits. It was cleared before the wait or after `execute()`, so a state change made by a signal sent with the
  start, a wake-up signalled while `execute()` ran, or an `apiToken` change made meanwhile (which must reload the data)
  was lost.
- `StatefulWorkflow`: `execute()` ran twice for each change the loop applied itself.
- `StatefulWorkflow`: a child's own change, queued while its parent's update arrived, never reached the parent; and an
  outside change queued behind the workflow's own write lost its per-entity events (such as `Listing.*:added`). Both
  came from applying queued changes from different origins as one batch.
- `StatefulWorkflow`: an action that waited for another action (for example `submit` waiting for `approve`) blocked
  it, and both hung; and `execute()` could run while an update-with-start's action was still running.
- `StateManager`: a change that fails to apply no longer leaves the state manager processing for good.
- Entity proxies: a write through the proxy of an entity whose id contains dots (such as `install.role`) no longer
  throws `"undefined" is not valid JSON`. The `<entity>.<id>.` prefix is removed as a whole before the rest of the
  mutation path is split.
- `StatefulWorkflow`: a managed path's `processData` runs with the workflow as `this`, like `condition` (it was called
  unbound).
- `StatefulWorkflow`: when a managed child's ID already exists (`WorkflowExecutionAlreadyStartedError`), the start is
  logged and skipped (attached to, with `children.strict`). It used to stop the whole state-change pass, so the other
  children of that change never started.

## 2.0.0

Strict by default, and runs on current Temporal SDKs. See [MIGRATION-2.0.md](./MIGRATION-2.0.md) for what to change.

### Breaking

- Temporal SDK `^1.27.0` as peer dependencies (`@temporalio/workflow`, `common`, `client`,
  `interceptors-opentelemetry`); Node.js `>=20.3.0`.
- `reflect-metadata` removed: decorator metadata is kept in a module-level `WeakMap`, because current SDK sandboxes
  freeze `Reflect` and the polyfill made every workflow fail to load.
- Workflows started on 1.x can fail replay on 2.0 workers: drain them or move to a new task queue (see the migration
  guide).
- `@Property()` is query-only by default; `set: true` (or a signal name) opts in, and `signalName` alone no longer
  creates a signal. The base class's control fields are no longer settable by signal. In `StatefulWorkflow`, `apiUrl`,
  `data`, `managedPaths`, `pendingUpdate` and `continueAsNew` are not settable by signal.
- `StatefulWorkflow.apiToken` is no longer a query or a memo value, the `params` query leaves it out, and a 1.x memo's
  `properties.apiToken` is dropped at continue-as-new.
- `pause`, `resume` and `cancel` signals need `@Temporal({ controlSignals: true })`; `subscribe` and `unsubscribe` need
  `@Temporal({ subscribeSignals: true })`.
- A `cancel` signal fails the run with a `CancelledFailure` instead of completing it.
- A `@Validator` that names no `@Action` fails the workflow at start-up (`InvalidValidator`).
- An `@Action`'s plain `Error` fails the Update as a non-retryable `ApplicationFailure`; `runAction` takes
  `(methodName, ...args)` and `bindActions` is on the base `Workflow`.
- Framework metadata can't be read with `Reflect.getMetadata`.
- `@Condition` fails with `ConditionTimeout` after its timeout; `@Conditional` no longer swallows errors; `@Guard`
  fails with `GuardFailed`.
- Any error in `setup` / `hooks` / `init` listeners fails the workflow (`WorkflowStartupError` for a plain `Error`).
- Queries no longer emit events.
- DSL: code statements need `allowDSLCode` / `allowCode`; only the own entries of the activity and step maps can run;
  a `wait` timeout fails (`DSLWaitTimeout`) and a throwing `when` / `wait` fails (`DSLConditionError`); nested
  failures keep their type; no `workflow` variable.

### Added

- `@Action` / `@Validator` as Workflow Updates on the base `Workflow`, with synchronous validators enforced and `name` /
  `unfinishedPolicy` options.
- `@Guard` is exported.
- `cancelChildren()` and `childCancellationTimeout`.

### Fixed

- A cancelled non-continueable workflow now closes as `CANCELLED` (1.x waited forever).
- A pause during a step-based workflow waits for `resume` instead of ending the run with steps skipped.
- A validator that returns a Promise rejects the Update instead of wedging the workflow until it times out.
- Child workflows are asked to cancel and awaited before the parent closes (1.x let the parent-close policy terminate
  them).
- `@Property({ set: 'name' })` uses the given signal name when `get` isn't a string.
- A subclass's `@Action`, `@Step`, `@Validator` and `@Hook` no longer modify its parent class's metadata.
- Continue-as-new uses `typedSearchAttributes`.
- Tests: `npm test` runs the unit suites, then each integration suite in its own process; merged workflow coverage is
  unwrapped. Before, a single run silently skipped the two integration suites and still exited 0.
- CI: the npm publish jobs never ran, because they read `needs.version-check` without depending on that job.

### Changed

- CI: tests also run on pull requests, on Node 22 and 24, after a build.
- Publishing is a manual run of the "Node.js Package" workflow on `main`, using npm trusted publishing (OIDC) instead
  of a stored token. It publishes only a version that has no tag yet, and only if the Test Suite passed for that exact
  commit on a push to `main`. A merge no longer tries to publish.
- Docs: updated for 2.0 (`@Property`, `@Action` / `@Validator`, `@Guard`, DSL code statements, `apiToken`); the
  StatefulWorkflow overview and introduction are rewritten. The package now includes `CHANGELOG.md` and
  `MIGRATION-2.0.md`.
