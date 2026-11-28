import * as workflow from '@temporalio/workflow';
import { Temporal } from '../../workflows';
import { Action, Property, Signal } from '../../decorators';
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
