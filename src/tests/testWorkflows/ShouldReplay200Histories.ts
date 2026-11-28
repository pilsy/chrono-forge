import { Temporal } from '../../workflows';
import { Property } from '../../decorators';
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
