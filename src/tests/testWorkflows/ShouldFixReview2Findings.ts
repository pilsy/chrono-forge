import * as workflow from '@temporalio/workflow';
import { Temporal } from '../../workflows';
import { Action, Property, Signal } from '../../decorators';
import { ManagedPaths, StatefulWorkflow } from '../../workflows/StatefulWorkflow';

/**
 * 2.0.1, second review: fixes for findings a second independent review of 54c289c turned up.
 */

/** A child that writes its own field, then awaits; its parent's update arrives meanwhile (per-origin batches). */
@Temporal({ schemaName: 'Listing' })
export class ShouldReportOwnWriteChild extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    user: { autoStart: false, workflowType: 'ShouldExecuteStateful', entityName: 'User' },
    photos: { autoStart: false, workflowType: 'ShouldExecuteStatefulChild', entityName: 'Photo' }
  };

  @Property({ set: false })
  protected phase = 'starting';

  async execute() {
    const listing = this.data as Record<string, any> | undefined;
    if (listing && !listing.status) {
      listing.status = 'working';
      this.phase = 'waiting';
      await workflow.condition(() => (this.data as Record<string, any> | undefined)?.name === 'Renamed', '20 seconds');
      this.phase = 'done';
    }
  }
}

@Temporal({ schemaName: 'User' })
export class ShouldReceiveChildOwnWrite extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    listings: { autoStart: true, workflowType: 'ShouldReportOwnWriteChild', entityName: 'Listing' }
  };
}

/** An action sent with the start, whose start data starts a managed child: execute() must not run while it runs. */
@Temporal({ schemaName: 'User' })
export class ShouldNotExecuteDuringAction extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    listings: { autoStart: true, workflowType: 'ShouldExecuteStatefulChild', entityName: 'Listing' }
  };

  protected inAction = false;

  @Property({ set: false })
  protected seen: Array<{ inAction: boolean }> = [];

  @Action<Record<string, any>, { done: boolean }>()
  protected async slowAction(): Promise<{ done: boolean }> {
    this.inAction = true;
    await workflow.sleep('2 seconds');
    this.inAction = false;
    return { done: true };
  }

  async execute() {
    this.seen.push({ inAction: this.inAction });
  }
}

/** One action writes state, then waits for a second action: the second must still run. */
@Temporal({ schemaName: 'User' })
export class ShouldRunDependentActions extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected approved = false;

  @Property({ set: false })
  protected submitting = false;

  @Action<Record<string, any>, { submitted: boolean }>()
  protected async submit(): Promise<{ submitted: boolean }> {
    (this.data as Record<string, any>).status = 'submitted';
    this.submitting = true;
    await workflow.condition(() => this.approved);
    return { submitted: true };
  }

  @Action<Record<string, any>, { approved: boolean }>()
  protected async approve(): Promise<{ approved: boolean }> {
    this.approved = true;
    return { approved: true };
  }
}

/** A subclass constructor that fills in a default in the start data: the start data applied must include it. */
@Temporal({ schemaName: 'User' })
export class ShouldKeepConstructorDefaults extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  constructor(params: any, options: any) {
    super(params, options);
    const data = this.params.data as Record<string, any> | undefined;
    this.params.data = { ...data, name: data?.name ?? 'Default name' };
  }
}

/** execute() writes a memo-backed property on every pass: the loop must idle until something wakes it. */
@Temporal({ schemaName: 'User' })
export class ShouldIdleAfterMemoWrite extends StatefulWorkflow {
  protected maxIterations: number = 50;

  @Property({ memo: 'passes', set: false })
  protected passes: number = 0;

  @Property({ memo: 'note', set: true })
  protected note: string = '';

  async execute() {
    this.passes = (this.passes ?? 0) + 1;
  }

  protected async onContinue(): Promise<Record<string, unknown>> {
    return { id: this.id, entityName: this.entityName, state: this.state };
  }
}

/** A state machine over a large state: each pass re-diffs the whole state, so a workflow task must run only a few. */
@Temporal({ schemaName: 'User', children: { autoStart: false } })
export class ShouldStepThroughLargeState extends StatefulWorkflow {
  protected maxIterations: number = 100000;

  @Property({ path: 'step', set: false })
  protected step!: number;

  async execute() {
    const user = this.data as Record<string, any> | undefined;
    if (user && (user.step ?? 0) < (user.limit ?? 0)) {
      user.step = (user.step ?? 0) + 1;
    }
  }
}

/** children.strict across continue-as-new: the new run attaches to the running children and keeps managing them. */
@Temporal({ schemaName: 'User', children: { strict: true } })
export class ShouldManageStrictChildrenAfterContinueAsNew extends StatefulWorkflow {
  protected maxIterations: number = 100000;
  protected managedPaths: ManagedPaths = {
    listings: { autoStart: true, workflowType: 'ShouldExecuteStatefulChild', entityName: 'Listing' }
  };

  @Signal()
  protected goCan(): void {
    this.continueAsNew = true;
  }
}

/** An apiToken rotated while execute() runs: the next pass loads the data again, with the new token. */
@Temporal({ schemaName: 'User' })
export class ShouldReloadForTokenChangedDuringExecute extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  @Property({ set: false })
  protected loads = 0;

  @Property({ set: false })
  protected loadedWith: string | undefined = undefined;

  @Property({ set: false })
  protected phase = 'starting';

  protected async loadData() {
    this.loads++;
    this.loadedWith = this.apiToken;
    return {};
  }

  async execute() {
    if (this.phase === 'starting') {
      this.phase = 'waiting';
      await workflow.condition(() => this.apiToken === 'new', '20 seconds');
      this.phase = 'done';
    }
  }
}
