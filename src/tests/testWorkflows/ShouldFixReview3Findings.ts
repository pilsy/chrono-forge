import * as workflow from '@temporalio/workflow';
import { Temporal } from '../../workflows';
import { Action, On, Property, Signal } from '../../decorators';
import { StatefulWorkflow } from '../../workflows/StatefulWorkflow';

/**
 * 2.0.1, third review: fixes for findings a third independent review of the 2.0.1 branch turned up.
 */

/** An action writes state, then waits for a signal; a second, trivial action meanwhile must still return. */
@Temporal({ schemaName: 'User' })
export class ShouldNotBlockBehindWaitingAction extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected approved = false;

  @Property({ set: false })
  protected submitting = false;

  @Signal()
  protected approveSignal(): void {
    this.approved = true;
  }

  @Action<Record<string, any>, { submitted: boolean }>()
  protected async submit(): Promise<{ submitted: boolean }> {
    (this.data as Record<string, any>).status = 'submitted';
    this.submitting = true;
    await workflow.condition(() => this.approved);
    return { submitted: true };
  }

  @Action<Record<string, any>, { pong: boolean }>()
  protected async ping(): Promise<{ pong: boolean }> {
    return { pong: true };
  }
}

/** An action arrives while the loop is processing a change (a slow 'updated' listener): execute() must not start
 * while it runs. */
@Temporal({ schemaName: 'User' })
export class ShouldNotStartExecuteDuringAction extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected inAction = false;
  protected slept = false;

  @Property({ set: false })
  protected seen: Array<{ phase: string; inAction: boolean; actionRunning?: boolean }> = [];

  @On('updated')
  protected async slowListener(): Promise<void> {
    const user = (this.state as Record<string, any>)?.User?.[this.id];
    if (user?.slow && !this.slept) {
      this.slept = true;
      await workflow.sleep('3 seconds');
    }
  }

  @Action<Record<string, any>, { done: boolean }>()
  protected async act(): Promise<{ done: boolean }> {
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

/** A memo-backed property written by a custom signal: the memo must update without anything else waking the loop. */
@Temporal({ schemaName: 'User' })
export class ShouldSaveMemoWrittenBySignal extends StatefulWorkflow {
  protected maxIterations: number = 1000;

  @Property({ memo: 'note', set: false })
  protected note: string = '';

  @Property({ set: false })
  protected executes = 0;

  @Signal()
  protected setNote(value: string): void {
    this.note = value;
  }

  async execute() {
    this.executes++;
  }
}
