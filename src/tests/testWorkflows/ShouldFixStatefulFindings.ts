import { Temporal } from '../../workflows';
import { Action, Property } from '../../decorators';
import { ManagedPaths, StatefulWorkflow } from '../../workflows/StatefulWorkflow';

/**
 * 2.0.1 fixes found while building one long-running StatefulWorkflow per agent with managed Task children.
 */

/** A managed path's processData runs with the workflow as `this` (like `condition`). */
@Temporal({ schemaName: 'User' })
export class ShouldBindProcessData extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    listings: {
      autoStart: true,
      workflowType: 'ShouldExecuteStatefulChild',
      entityName: 'Listing',
      // `this` typed as the subclass: its protected members (here `id`) are usable without a cast.
      processData(this: ShouldBindProcessData, listing: Record<string, any>) {
        return { ...listing, name: `${listing.name} via ${this.id}` };
      }
    }
  };
}

/** One managed child whose ID already exists must not stop the other children of the same change from starting. */
@Temporal({ schemaName: 'User' })
export class ShouldSkipExistingChild extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    listings: {
      autoStart: true,
      workflowType: 'ShouldExecuteStatefulChild',
      entityName: 'Listing'
    }
  };
}

/** children.strict: REJECT_DUPLICATE, ABANDON on parent close, no retries, no restart after an outside cancel. */
@Temporal({ schemaName: 'User', children: { strict: true } })
export class ShouldUseStrictChildren extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    listings: {
      autoStart: true,
      workflowType: 'ShouldExecuteStatefulChild',
      entityName: 'Listing'
    }
  };
}

/** Start data is in state before handlers that arrive with the start: a signal's change survives, an action sees it. */
@Temporal({ schemaName: 'User' })
export class ShouldLoadStartDataFirst extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    listings: {
      autoStart: true,
      workflowType: 'ShouldExecuteStatefulChild',
      entityName: 'Listing'
    }
  };

  @Property({ path: 'listings' })
  protected listings!: Record<string, any>[];

  @Action<Record<string, any>, { count: number }>()
  protected async addListing(listing: Record<string, any>): Promise<{ count: number }> {
    this.listings.push(listing);
    return { count: this.listings.length };
  }
}

/** execute() must run for a state change that was processed before the loop first waited (e.g. signal-with-start). */
@Temporal({ schemaName: 'User' })
export class ShouldRunExecuteAfterEarlySignal extends StatefulWorkflow {
  protected maxIterations: number = 1000;
  protected managedPaths: ManagedPaths = {
    listings: { autoStart: false, workflowType: 'ShouldExecuteStatefulChild', entityName: 'Listing' }
  };

  async execute() {
    const user = this.data as Record<string, any> | undefined;
    if (user && (user.listings ?? []).length && user.seen !== user.listings.length) {
      user.seen = user.listings.length;
    }
  }
}
