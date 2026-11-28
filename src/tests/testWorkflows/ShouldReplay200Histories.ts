import * as workflow from '@temporalio/workflow';
import { Temporal, Workflow } from '../../workflows';
import { Action, On, Property, Signal } from '../../decorators';
import { StatefulWorkflow } from '../../workflows/StatefulWorkflow';

/**
 * 2.0.1 replay: workflows whose histories were recorded on 2.0.0 (src/tests/fixtures/histories). 2.0.1 changes the
 * commands these issue (no 2.5 s sleep between passes, wake-ups consumed after the wait), so it must replay those
 * histories with 2.0.0's behaviour. Keep their code as it is: the recorded histories depend on it.
 */

/** A state-machine execute(): writes one step per pass, so 2.0.0 slept 2.5 s after each pass. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Steps extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  async execute() {
    const user = this.data as Record<string, any> | undefined;
    if (user && (user.step ?? 0) < 2) {
      user.step = (user.step ?? 0) + 1;
    }
  }
}

/** Counts execute() passes; never writes state itself. The recorded run also got one `update` signal. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Passes extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  @Property({ set: false })
  protected passes = 0;

  async execute() {
    this.passes++;
  }
}

/*
 * Review 3: more workflows whose 2.0.0 histories pin the other 2.0.1 gates (dispatch order, memo wake-up, action
 * pre-processing, wake-up timing, managed paths on first need, the base Workflow loop). Recorded on 57ff7e1 by
 * driving each one as its test name below says; see the replay test in StatefulWorkflow.test.ts.
 */

/** A managed child: writes its own status once. */
@Temporal({ schemaName: 'Listing' })
export class ShouldReplay200Child extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: any = {
    user: { autoStart: false, entityName: 'User' },
    photos: { autoStart: false, entityName: 'Photo' }
  };

  async execute() {
    const listing = this.data as Record<string, any> | undefined;
    if (listing && !listing.status) listing.status = 'working';
  }
}

/**
 * A parent with managed listings and an action that writes, sleeps and writes again. Recorded runs: an update and the
 * `rename` action while the child writes its own status; and a signal-with-start whose start data has no listings and
 * whose signal adds one.
 */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Parent extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: any = {
    listings: { autoStart: true, workflowType: 'ShouldReplay200Child', entityName: 'Listing' },
    likes: { autoStart: false, entityName: 'Like' },
    photos: { autoStart: false, entityName: 'Photo' },
    friends: { autoStart: false, entityName: 'User' }
  };

  @Property({ set: false })
  protected passes = 0;

  @Action()
  protected async rename(name: string) {
    (this.data as Record<string, any>).name = name;
    await workflow.sleep('1 second');
    (this.data as Record<string, any>).label = name;
    return { ok: true };
  }

  async execute() {
    this.passes++;
  }
}

/** Memo-backed properties: written by execute(), by a custom signal, and by the property's own signal. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Memo extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  @Property({ memo: 'passes', set: false })
  protected passCount = 0;

  @Property({ memo: 'note', set: false })
  protected note = '';

  @Property({ memo: 'label', set: true })
  protected label = '';

  @Property({ set: false })
  protected executes = 0;

  @Signal()
  protected setNote(value: string) {
    this.note = value;
  }

  async execute() {
    this.executes++;
    if (this.executes <= 3) this.passCount = this.executes;
  }
}

/** The base Workflow loop: execute() wakes itself 4 times; a signal wakes it too. */
@Temporal()
export class ShouldReplay200Base extends Workflow {
  @Property({ set: false })
  protected passes = 0;

  constructor(args: any, options: any) {
    super(args, options);
    this.isContinueable = true;
  }

  @Signal()
  protected wake() {
    this.pendingIteration = true;
  }

  async execute() {
    this.passes++;
    if (this.passes < 4) this.pendingIteration = true;
    return this.passes;
  }
}

/** Update-with-start: an action that reads the start data, which starts a managed child. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Uws extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: any = {
    listings: { autoStart: true, workflowType: 'ShouldReplay200Child', entityName: 'Listing' }
  };

  @Action()
  protected async count() {
    return { count: (this.data as Record<string, any>)?.listings?.length ?? -1 };
  }
}

/** A signal (apiToken) while execute() waits. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Token extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  @Property({ set: false })
  protected loads = 0;

  @Property({ set: false })
  protected phase = 'starting';

  protected async loadData() {
    this.loads++;
    return {};
  }

  async execute() {
    if (this.phase === 'starting') {
      this.phase = 'waiting';
      await workflow.condition(() => this.apiToken === 'new', '10 seconds');
      this.phase = 'done';
    }
  }
}

/** An action that arrives while the loop is processing a change (a slow 'updated' listener). */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Race extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected inAction = false;
  protected slept = false;

  @Property({ set: false })
  protected seen: any[] = [];

  @On('updated')
  protected async slowListener() {
    const user = (this.state as Record<string, any>)?.User?.[this.id];
    if (user?.slow && !this.slept) {
      this.slept = true;
      await workflow.sleep('3 seconds');
    }
  }

  @Action()
  protected async act() {
    this.inAction = true;
    await workflow.sleep('2 seconds');
    this.inAction = false;
    return { done: true };
  }

  async execute() {
    const user = (this.state as Record<string, any>)?.User?.[this.id];
    if (!user?.slow) return;
    this.seen.push({ phase: 'start', inAction: this.inAction, actionRunning: this.actionRunning });
    await workflow.sleep('1 second');
    this.seen.push({ phase: 'end', inAction: this.inAction });
  }
}

/** An action that writes, then waits for a signal; a second, trivial action meanwhile. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200Block extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected approved = false;

  @Property({ set: false })
  protected submitting = false;

  @Signal()
  protected approveSignal() {
    this.approved = true;
  }

  @Action()
  protected async submit() {
    (this.data as Record<string, any>).status = 'submitted';
    this.submitting = true;
    await workflow.condition(() => this.approved);
    return { submitted: true };
  }

  @Action()
  protected async ping() {
    return { pong: true };
  }
}

/*
 * Review 4: workflows whose execute() or loadData() issue commands, so the wake-up and update gates change a 2.0.0 run's
 * commands mid-history, not only at its end.
 */

/** The base Workflow loop: execute() issues a timer and wakes itself once; a later signal makes it upsert the memo. */
@Temporal()
export class ShouldReplay200BaseTimer extends Workflow {
  @Property({ set: false })
  protected passes = 0;

  protected finish = false;

  constructor(args: any, options: any) {
    super(args, options);
    this.isContinueable = true;
  }

  @Signal()
  protected fin() {
    this.finish = true;
    this.pendingIteration = true;
  }

  async execute() {
    this.passes++;
    if (this.finish) {
      workflow.upsertMemo({ fin: this.passes });
      return this.passes;
    }
    await workflow.sleep(10);
    if (this.passes < 2) this.pendingIteration = true;
    return this.passes;
  }
}

/** The same for StatefulWorkflow. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200StatefulTimer extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  @Property({ set: false })
  protected passes = 0;

  protected finish = false;

  @Signal()
  protected fin() {
    this.finish = true;
    this.pendingIteration = true;
  }

  async execute() {
    this.passes++;
    if (this.finish) {
      workflow.upsertMemo({ fin: this.passes });
      return;
    }
    await workflow.sleep(10);
    if (this.passes < 2) this.pendingIteration = true;
  }
}

/** loadData() issues a timer; the apiToken changes while execute() waits; a later signal upserts the memo. */
@Temporal({ schemaName: 'User' })
export class ShouldReplay200TokenLoad extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  @Property({ set: false })
  protected loads = 0;

  @Property({ set: false })
  protected phase = 'starting';

  protected finish = false;

  @Signal()
  protected fin() {
    this.finish = true;
    this.pendingIteration = true;
  }

  protected async loadData() {
    this.loads++;
    await workflow.sleep(10);
    return {};
  }

  async execute() {
    if (this.finish) {
      workflow.upsertMemo({ fin: this.loads });
      return;
    }
    if (this.phase === 'starting') {
      this.phase = 'waiting';
      await workflow.condition(() => this.apiToken === 'new', '10 seconds');
      this.phase = 'done';
    }
  }
}
