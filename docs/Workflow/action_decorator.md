### **`@Action` Decorator**

#### **Introduction to the `@Action` Decorator**

The `@Action` decorator is a core feature in the ChronoForge framework that allows developers to define typed, executable actions within a workflow. Actions represent discrete units of business logic that can be executed as part of the workflow's operation, with optional type safety and execution control.

#### **Purpose of the `@Action` Decorator**

- **Defines Executable Actions**: The primary purpose of the `@Action` decorator is to register a method as an executable action within a workflow, making it available for orchestration and execution.
- **Enables Type Safety**: Actions can be configured with input and output types, providing compile-time type checking and better IDE support.
- **Controls Execution Flow**: Actions can be configured as blocking or non-blocking, affecting how they impact workflow execution.
- **Integrates with State Management**: Actions are designed to work seamlessly with the workflow's state management system, enabling predictable state updates.
- **Supports Traceability**: Actions provide a clear record of operations performed within the workflow, enhancing visibility and debugging.

#### **How the `@Action` Decorator Works**

Since 2.0, `@Action` works on every `Workflow`, not only `StatefulWorkflow`: each action is bound as a Temporal **Workflow Update** named after the method (or `options.name`). Clients call it with `handle.executeUpdate('name', { args: [input] })`.

When the `@Action` decorator is applied to a method in a workflow class, it performs the following:

1. **Registers the Method as an Action**: The method is registered in the workflow's metadata as an executable action.
2. **Configures Execution Behavior**: Sets up whether the action blocks workflow execution.
3. **Establishes Type Definitions**: When provided, associates input and output type definitions with the action.
4. **Enables State Tracking**: Prepares the action for integration with the state management system.

#### **Configuration Options**

The `@Action` decorator accepts an optional configuration object with the following properties:

```typescript
export interface ActionOptions<TInput = any, TOutput = any> {
  name?: string;                                // Update name (defaults to the method name)
  unfinishedPolicy?: HandlerUnfinishedPolicy;   // what happens if the workflow closes while the Update runs
  blocking?: boolean;
  inputType?: TInput;
  outputType?: TOutput;
}
```

- **`blocking`**: Boolean flag indicating whether the action blocks workflow execution
- **`inputType`**: Type definition for the action's input parameters
- **`outputType`**: Type definition for the action's return value

#### **Usage Examples**

##### **Basic Action Definition**

```typescript
import { StatefulWorkflow, Action } from 'chrono-forge';

interface CreateOrderInput {
  customerId: string;
  items: { productId: string; quantity: number }[];
}

interface Order {
  id: string;
  customerId: string;
  items: { productId: string; quantity: number }[];
  status: string;
  createdAt: string;
}

class OrderWorkflow extends StatefulWorkflow {
  @Action<CreateOrderInput, Order>()
  protected async createOrder(input: CreateOrderInput): Promise<Order> {
    const order: Order = {
      id: `order-${Date.now()}`,
      customerId: input.customerId,
      items: input.items,
      status: 'created',
      createdAt: new Date().toISOString()
    };
    
    // Update workflow state
    await this.stateManager.dispatch(
      updateEntity(order, 'Order'),
      false,
      workflow.workflowInfo().workflowId
    );
    
    return order;
  }
}
```

##### **Using Blocking Actions**

Blocking actions prevent other actions from executing until they complete:

```typescript
class PaymentWorkflow extends StatefulWorkflow {
  @Action<ProcessPaymentInput, PaymentResult>({
    blocking: true // This action will prevent other actions from running concurrently
  })
  protected async processPayment(input: ProcessPaymentInput): Promise<PaymentResult> {
    // Critical payment processing logic that shouldn't run concurrently with other actions
    // ...
    
    return paymentResult;
  }
}
```

##### **Action with Complex State Updates**

Actions can perform complex state updates, including multiple dispatch operations:

```typescript
@Action<ShipOrderInput, ShipmentResult>()
protected async shipOrder(input: ShipOrderInput): Promise<ShipmentResult> {
  // First verify order exists and is ready to ship
  const order = this.getEntity('Order', input.orderId);
  if (!order) {
    throw new Error(`Order ${input.orderId} not found`);
  }
  
  if (order.status !== 'paid') {
    throw new Error(`Order ${input.orderId} is not ready for shipment`);
  }
  
  // Create shipment record
  const shipment = {
    id: `shipment-${Date.now()}`,
    orderId: input.orderId,
    carrier: input.carrier,
    trackingNumber: input.trackingNumber,
    status: 'created',
    createdAt: new Date().toISOString()
  };
  
  // Update both the shipment and the order in a coordinated way
  await this.stateManager.dispatch(
    updateEntity(shipment, 'Shipment'),
    false,
    workflow.workflowInfo().workflowId
  );
  
  await this.stateManager.dispatch(
    updateEntityPartial(
      { id: input.orderId, status: 'shipped', shipmentId: shipment.id },
      'Order'
    ),
    false,
    workflow.workflowInfo().workflowId
  );
  
  return { shipment, success: true };
}
```

#### **Validating Actions with `@Validator`**

The `@Validator` decorator complements `@Action` by providing a way to validate action inputs before execution:

```typescript
import { StatefulWorkflow, Action, Validator } from 'chrono-forge';

class OrderWorkflow extends StatefulWorkflow {
  @Action<CreateOrderInput, Order>()
  protected async createOrder(input: CreateOrderInput): Promise<Order> {
    // Implementation...
  }
  
  @Validator<CreateOrderInput>('createOrder')
  protected validateCreateOrder(input: CreateOrderInput) {
    if (!input.customerId) {
      throw new Error('Customer ID is required');
    }
    
    if (!input.items || input.items.length === 0) {
      throw new Error('Order must contain at least one item');
    }
    
    for (const item of input.items) {
      if (!item.productId) {
        throw new Error('Product ID is required for all items');
      }
      if (item.quantity <= 0) {
        throw new Error('Item quantity must be greater than zero');
      }
    }
  }
}
```

The validator runs as the Update's validator, before the Update is accepted. If it throws, the Update is rejected, the action doesn't run, the caller gets the error, and nothing is written to the workflow history.

**Validators must be synchronous.** Temporal ignores a validator's return value, so an `async` validator that rejects would still accept the Update. Since 2.0 an `async` validator fails the workflow at start-up (`ApplicationFailure` type `InvalidValidator`), and a validator that returns a Promise rejects the Update. Validators are collected along the class chain; a subclass's validator for the same action wins.

#### **Action Execution Flow**

When an action is executed, the following occurs:

1. If a validator exists for the action, it runs first; if it throws, the Update is rejected and nothing below happens.
2. In `StatefulWorkflow`, the `actionRunning` guard is set: while any action runs, the workflow loop doesn't start processing state or start `execute()` (an action that arrives while `execute()` already runs still overlaps it, as in 2.0.0). Since 2.0.1 the guard counts running actions; actions don't wait for each other, so an action that waits for another one doesn't block it. If actions keep overlapping, so that one is always running, `execute()` can be held off indefinitely.
3. In `StatefulWorkflow` (2.0.1), changes still queued (such as the start data in an update-with-start) are applied first, so the action sees the latest state.
4. The action method is called with the provided input. On a plain `Workflow`, its result or error goes straight back to the caller; the remaining steps apply to `StatefulWorkflow`.
5. Any errors during execution are caught and logged.
6. The guard is released and the `pendingIteration` flag is set to trigger a state update cycle.
7. The system waits for the loop to pick up the changes and for any pending state operations to complete. Since 2.0.1, if other actions are still running, or one starts while it waits, the action applies its changes itself and returns instead; the loop picks them up when the last action ends. A last action running alone can return before its changes are applied if the loop, woken by it, is held up loading data (a pending `apiToken` update) or paused; they are applied on the loop's next pass.
8. The result is returned to the caller, or any error is propagated.

#### **Best Practices for Using Actions**

1. **Keep Actions Focused**: Each action should perform a single logical operation. Break complex operations into multiple actions.
2. **Use Descriptive Names**: Action names should clearly indicate their purpose (e.g., `createOrder`, `processPayment`, `updateCustomerProfile`).
3. **Leverage Type Safety**: Always specify input and output types for your actions to take advantage of TypeScript's type checking.
4. **Validate Inputs**: Use the `@Validator` decorator to validate action inputs, especially for user-generated data.
5. **Handle Errors Gracefully**: Implement proper error handling within actions, and design actions to be resilient to failures.
6. **Design for Idempotency**: Where possible, make actions idempotent so they can be safely retried if needed.
7. **Document Complex Actions**: Add detailed documentation for actions with complex business logic or state modifications.

#### **Integration with StatefulWorkflow**

The `@Action` decorator is primarily designed for use in `StatefulWorkflow` classes, where it integrates with the state management system. This integration provides several benefits:

- **State Consistency**: Actions ensure state updates are performed in a controlled and traceable manner.
- **Event Generation**: State changes made by actions trigger appropriate events for subscribers.
- **Concurrency Control**: The action system prevents race conditions when multiple actions attempt to modify the same state.
- **State Persistence**: Actions work with the memo persistence system to ensure state durability.

For more advanced usage of the action system, including complex state transformations and integration with external systems, see the [StatefulWorkflow Action System](../StatefulWorkflow/action_system.md) documentation.
