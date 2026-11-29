import * as workflow from '@temporalio/workflow';
import { Temporal } from '../../workflows';
import { Action, On, Property, Signal } from '../../decorators';
import { StatefulWorkflow } from '../../workflows/StatefulWorkflow';

/**
 * 2.0.1, fourth review: fixes for findings a fourth independent review of the 2.0.1 branch turned up.
 */

/**
 * The last running action ends while the loop applies its changes (a slow 'updated' listener), and a second action
 * that waits for a signal arrives meanwhile: the first action must still return.
 */
@Temporal({ schemaName: 'User' })
export class ShouldReturnLastActionDuringProcessing extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected slept = false;
  protected go = false;

  @Property({ set: false })
  protected waiterIn = false;

  @Property({ set: false })
  protected execs: Array<{ slow?: boolean; w?: number; actionsRunning: number }> = [];

  @Signal()
  protected goSignal(): void {
    this.go = true;
  }

  @On('updated')
  protected async slowListener(): Promise<void> {
    const user = (this.state as Record<string, any>)?.User?.[this.id];
    if (user?.slow && !this.slept) {
      this.slept = true;
      await workflow.sleep('3 seconds');
    }
  }

  @Action<Record<string, any>, { first: boolean }>()
  protected async first(): Promise<{ first: boolean }> {
    (this.data as Record<string, any>).slow = true;
    return { first: true };
  }

  @Action<Record<string, any>, { waiter: boolean }>()
  protected async waiter(): Promise<{ waiter: boolean }> {
    this.waiterIn = true;
    await workflow.condition(() => this.go);
    (this.data as Record<string, any>).w = 1;
    return { waiter: true };
  }

  async execute() {
    const user = (this.data ?? {}) as Record<string, any>;
    this.execs.push({ slow: user.slow, w: user.w, actionsRunning: this.actionsRunning });
  }
}

/**
 * 2.0.1, fifth review: an action that writes and returns without an await while another action waits for a signal and
 * the loop is idle. Its writes must be applied when it returns, not left queued until the other action ends.
 */
@Temporal({ schemaName: 'User' })
export class ShouldApplyWritesOfActionReturningWhileAnotherWaits extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected go = false;

  @Property({ set: false })
  protected waiting = false;

  @Property({ set: false })
  protected execs: Array<{ flag?: number; actionsRunning: number }> = [];

  @Signal()
  protected goSignal(): void {
    this.go = true;
  }

  @Action<Record<string, any>, { waiter: boolean }>()
  protected async waiter(): Promise<{ waiter: boolean }> {
    this.waiting = true;
    await workflow.condition(() => this.go);
    return { waiter: true };
  }

  @Action<Record<string, any>, { written: boolean }>()
  protected async writer(): Promise<{ written: boolean }> {
    (this.data as Record<string, any>).flag = 1;
    return { written: true };
  }

  async execute() {
    const user = (this.data ?? {}) as Record<string, any>;
    this.execs.push({ flag: user.flag, actionsRunning: this.actionsRunning });
  }
}
