/* eslint-disable @typescript-eslint/no-floating-promises */
/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck

import { StatefulWorkflowParams } from '../index';
import { v4 as uuid4 } from 'uuid';
import { SchemaManager } from '../store/SchemaManager';
import * as workflows from './testWorkflows';
import { normalizeEntities } from '../store';
import { getCompositeKey, getMemo, limitRecursion } from '../utils';
import { TestAction } from './testWorkflows/ShouldExecuteStateful';
import { omit } from 'lodash';
import { WithStartWorkflowOperation } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils';
import fs from 'fs';
import path from 'path';
import { PATCH_2_0_1 } from '../workflows';

describe('StatefulWorkflow', () => {
  /**
   * Poll `read` until `done` holds or `timeout` ms pass, then return the last value read, so the assertion after it
   * shows what was seen. A read that throws (e.g. a query before the workflow exists) is retried until the deadline.
   */
  const waitFor = async <T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    timeout = 15000,
    interval = 200
  ): Promise<T> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        const value = await read();
        if (done(value) || Date.now() > deadline) return value;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  };
  const statusOf = async (handle) => (await handle.describe()).status.name;

  let execute: (
    workflowName: string,
    params: StatefulWorkflowParams,
    timeout: number
  ) => ReturnType<client.workflow.start>;
  let client: ReturnType<typeof getClient>;
  jest.setTimeout(200000);

  beforeEach(() => {
    client = getClient();

    execute = (workflowName: string, params: StatefulWorkflowParams, workflowExecutionTimeout = 120000) => {
      console.log(`Starting workflow: ${params.entityName}-${params.id}`);
      return client.workflow.start(workflowName, {
        taskQueue: 'test',
        workflowExecutionTimeout,
        workflowId: `${params.entityName}-${params.id}`,
        args: [params]
      });
    };
  });

  afterAll(() => {
    // @ts-ignore
    global.mergeWorkflowCoverage();
  });

  describe('Workflow Initialization and State Validation', () => {
    it('Should use state provided in params', async () => {
      const userId = uuid4();
      const data = {
        id: userId,
        listings: [{ id: uuid4(), name: 'Awesome test listing' }]
      };
      const normalizedData = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));

      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        state: normalizedData
      });
      await sleep();
      const state = await handle.query('state');
      expect(state).toEqual(normalizedData);
    });

    it('Should initialise state from data params', async () => {
      const data = { id: uuid4(), listings: [{ id: uuid4(), name: 'Awesome test listing' }] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      const expectedInitial = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      await sleep();

      const state = await handle.query('state');
      expect(state).toEqual(expectedInitial);
    });

    it('Should initialize workflow without initial state', async () => {
      const userId = uuid4();
      const handle = await execute(workflows.ShouldExecuteStateful, { id: userId, entityName: 'User', state: {} });
      await sleep();
      const state = await handle.query('state');
      expect(state).toEqual({});
    });

    it('Should initialize workflow with partial data and set missing properties to defaults', async () => {
      const userId = uuid4();
      const partialData = { id: userId };
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: partialData
      });
      await sleep();
      const state = await handle.query('state');
      expect(state).toHaveProperty('User');
      expect(state.User).toHaveProperty(userId);
    });

    it('Should initialize workflow with invalid data and handle gracefully', async () => {
      const userId = uuid4();
      const invalidData = { id: userId, invalidField: 'invalid' };
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: invalidData
      });
      await sleep();
      const state = await handle.query('state');
      expect(state.User[userId]).toHaveProperty('invalidField');
    });
  });

  describe('ContinueAsNew', () => {
    it('Should continue as new', async () => {
      const data = { id: uuid4() };
      const handle = await execute(workflows.ShouldImplementStatefulOnContinue, {
        id: data.id,
        entityName: 'User',
        data
      });
      await sleep();

      const state = await handle.query('state');
      expect(state).toEqual(normalizeEntities(data, SchemaManager.getInstance().getSchema('User')));
      const { state: initialMemoValue } = await getMemo(handle);
      expect(initialMemoValue).toEqual(state);

      await handle.signal('continueAsNew', true);
      await sleep(2500);
    });
  });

  describe('@Debounce() decorator', () => {
    it('Should debounce properly', async () => {
      const data = { id: uuid4(), listings: [{ id: uuid4(), name: 'Awesome test listing' }] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      const expectedInitial = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      await sleep();

      const state = await handle.query('state');
      expect(state).toEqual(expectedInitial);

      const counter = await handle.query('counter');
      expect(counter).toBe(0);

      await handle.signal('incrementNumberTest');
      await sleep(1500);

      expect(await handle.query('counter')).toBe(1);
    });
  });

  describe('State Update Mechanisms', () => {
    it('Should update state correctly when there are no children', async () => {
      const data = { id: uuid4() };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      const expectedInitial = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      await sleep(2500);

      // Initial state verification
      const state = await handle.query('state');
      expect(state).toEqual(expectedInitial);

      const initalExpectedMemo = state;
      const { state: initialMemoValue } = await getMemo(handle);
      expect(initialMemoValue).toEqual(initalExpectedMemo);

      // Update state
      const updatedData = { ...data, update: 'fromUpdate' };
      const expectedUpdated = normalizeEntities(updatedData, SchemaManager.getInstance().getSchema('User'));

      await handle.signal('update', { data: updatedData, entityName: 'User' });
      await sleep(2500);

      const updatedState = await handle.query('state');
      expect(updatedState).toEqual(expectedUpdated);

      const updatedExpectedMemo = expectedUpdated;
      const { state: updatedMemoValue } = await getMemo(handle);
      expect(updatedMemoValue).toEqual(updatedExpectedMemo);
    });

    it('Should update state and child workflow and maintain state in parent and child correctly', async () => {
      const userId = uuid4();
      const data = { id: userId, listings: [{ id: uuid4(), name: 'Awesome test listing', user: userId }] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      const expectedInitial = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      await sleep(2500);

      // Initial state verification
      const state = await handle.query('state');
      expect(state).toEqual(expectedInitial);

      const initalExpectedMemo = state;
      const { state: initialMemoValue } = await getMemo(handle);
      expect(initialMemoValue).toEqual(initalExpectedMemo);

      // Update state
      data.fromUpdate = 'fromUpdate';
      data.listings[0].fromUpdate = 'fromUpdate';
      const expectedUpdated = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));

      await handle.signal('update', { data, entityName: 'User' });
      await sleep(2500);

      const updatedState = await handle.query('state');
      expect(updatedState).toEqual(expectedUpdated);

      const updatedExpectedMemo = expectedUpdated;
      const { state: updatedMemoValue } = await getMemo(handle);
      expect(updatedMemoValue).toEqual(updatedExpectedMemo);

      // Verify child workflow state
      const childHandle = await client.workflow.getHandle(`Listing-${data.listings[0].id}`);
      const updatedListingState = await childHandle.query('state');
      expect(updatedListingState).toEqual({
        ...expectedUpdated,
        User: {
          [userId]: omit(expectedUpdated.User[userId], 'listings')
        }
      });

      await childHandle.signal('update', {
        data: { ...data.listings[0], fromUpdate: 'directly' },
        entityName: 'Listing',
        strategy: '$merge'
      });
      await sleep(2500);

      const parentData = await handle.query('state');
      const childData = await childHandle.query('state');

      const finalExpected = normalizeEntities(
        { ...data, fromUpdate: 'fromUpdate', listings: [{ ...data.listings[0], fromUpdate: 'directly' }] },
        SchemaManager.getInstance().getSchema('User')
      );
      expect(parentData).toEqual(finalExpected);
      expect(childData).toEqual({
        ...finalExpected,
        User: {
          [userId]: omit(finalExpected.User[userId], 'listings')
        }
      });
    });

    it('Should correctly handle deep nested updates in the state', async () => {
      const id = uuid4();
      const listingId = uuid4();
      const photoId = uuid4();

      const data = {
        id,
        listings: [{ id: listingId, photos: [{ id: photoId, name: 'Nested Item', listing: listingId }] }]
      };
      const expectedInitialState = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));

      const handle = await execute(workflows.ShouldExecuteStateful, { id, entityName: 'User', data });
      await sleep(2500);

      const state = await handle.query('state');
      expect(state).toEqual(expectedInitialState);

      data.listings[0].photos[0].name = 'Updated Nested';
      const expectedUpdatedState = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));

      await handle.signal('update', {
        data,
        entityName: 'User'
      });
      await sleep(2500);

      const updatedState = await handle.query('state');
      expect(updatedState).toEqual(expectedUpdatedState);
    });

    it('Should correctly handle batch updates and state synchronization across workflows', async () => {
      const data = {
        id: uuid4(),
        listings: [
          { id: uuid4(), name: 'Listing 1' },
          { id: uuid4(), name: 'Listing 2' }
        ]
      };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(5000);

      const batchUpdate = { listings: data.listings.map((listing) => ({ ...listing, updated: 'batch' })) };
      await handle.signal('update', { data: { ...data, ...batchUpdate }, entityName: 'User' });
      await sleep(5000);

      const stateAfterBatchUpdate = await handle.query('state');
      data.listings.forEach((listing) => {
        expect(stateAfterBatchUpdate.Listing[listing.id].updated).toEqual('batch');
      });
    });

    it('Should handle different merging strategies', async () => {
      const userId = uuid4();
      const initialData = { id: userId, name: 'Initial' };
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: initialData
      });
      await sleep();

      // Update using $merge strategy
      const updatedDataMerge = { id: userId, age: 30 };
      await handle.signal('update', { data: updatedDataMerge, entityName: 'User', strategy: '$merge' });
      await sleep();
      const mergedState = await handle.query('state');
      expect(mergedState.User[userId]).toHaveProperty('name', 'Initial');
      expect(mergedState.User[userId]).toHaveProperty('age', 30);

      // Update using $set strategy
      const updatedDataReplace = { id: userId, newField: 'Replaced' };
      await handle.signal('update', { data: updatedDataReplace, entityName: 'User', strategy: '$replace' });
      await sleep();
      const replacedState = await handle.query('state');
      expect(replacedState.User[userId]).not.toHaveProperty('name');
      expect(replacedState.User[userId]).toHaveProperty('newField', 'Replaced');
    });

    it('Should maintain consistency during concurrent updates', async () => {
      const userId = uuid4();
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: { id: userId, name: 'Initial' }
      });
      await sleep();

      await handle.signal('update', { data: { id: userId, age: 25 }, entityName: 'User' });
      await handle.signal('update', { data: { id: userId, age: 30 }, entityName: 'User' });
      await handle.signal('update', { data: { id: userId, age: 35 }, entityName: 'User' });

      await sleep();
      const state = await handle.query('state');
      expect(state.User[userId]).toHaveProperty('age', 35); // Last update should win
    });
  });

  describe('@Action', () => {
    it('Should update state and child workflow and maintain state in parent and child correctly', async () => {
      const data = { id: uuid4(), listings: [{ id: uuid4(), name: 'Awesome test listing' }] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      const expectedInitial = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      await sleep();

      // Initial state verification
      const state = await handle.query('state');
      expect(state).toEqual(expectedInitial);

      // Update state
      const updatedData = {
        ...data,
        fromUpdate: 'updated',
        listings: [{ ...data.listings[0] }]
      };
      const expectedUpdated = normalizeEntities(updatedData, SchemaManager.getInstance().getSchema('User'));

      const updateId = uuid4();
      const action: TestAction = {
        actionId: updateId,
        type: 'testAction',
        payload: {
          fromUpdate: 'updated'
        }
      };

      await handle.executeUpdate('testAction', {
        args: [action],
        updateId
      });

      await sleep();

      const updatedState = await handle.query('state');
      expect(updatedState).toEqual(omit(expectedUpdated, 'fromUpdate'));
    });
  });

  describe('Workflow Control Signals', () => {
    it('Should pause and resume workflow execution', async () => {
      const listingId = uuid4();
      const data = {
        id: uuid4(),
        listings: [{ id: listingId, name: 'Test Listing' }]
      };
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        data,
        status: 'paused'
      });
      await sleep(5000);

      const status = await handle.query('status');
      expect(status).toBe('paused');

      // Pause the workflow
      await handle.signal('resume');
      await sleep();

      // Verify workflow is paused
      const statusAfterPause = await handle.query('status');
      expect(statusAfterPause).toBe('running');

      // Resume the workflow
      await handle.signal('pause');
      await sleep();

      // Verify workflow is running again
      const statusAfterResume = await handle.query('status');
      expect(statusAfterResume).toBe('paused');

      await handle.signal('status', 'complete');
      await sleep();
      await handle.result();
    });

    it('Should cancel workflow execution', async () => {
      const listingId = uuid4();
      const data = {
        id: uuid4(),
        listings: [{ id: listingId, name: 'Test Listing' }]
      };
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        data
      });
      await sleep(5000);

      // Cancel the workflow
      await handle.signal('cancel');

      // 2.0: a cancel signal stops the workflow and fails the run (1.x ended it COMPLETED).
      await expect(handle.result()).rejects.toThrow();
      expect(await handle.query('status')).toBe('cancelled');
      expect((await handle.describe()).status.name).toBe('FAILED');
    });

    it('Should cancel child workflows when the parent is cancelled (2.0: children end CANCELLED, not TERMINATED)', async () => {
      const listingId = uuid4();
      const data = { id: uuid4(), listings: [{ id: listingId, name: 'Test Listing' }] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(5000);

      const childHandle = getClient().workflow.getHandle(`Listing-${listingId}`);
      expect((await childHandle.describe()).status.name).toBe('RUNNING');

      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      await sleep(1000);

      expect((await handle.describe()).status.name).toBe('CANCELLED');
      expect((await childHandle.describe()).status.name).toBe('CANCELLED');
    });

    it('Should register no signal for data, managedPaths, pendingUpdate or continueAsNew, and no apiToken query (2.0)', async () => {
      const data = { id: uuid4(), listings: [] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(2000);
      const meta = await handle.query('__temporal_workflow_metadata');
      const names = (list) => (list ?? []).map((d) => d.name);
      const signals = names(meta?.definition?.signalDefinitions);
      const queries = names(meta?.definition?.queryDefinitions);
      for (const field of ['data', 'managedPaths', 'pendingUpdate', 'continueAsNew']) {
        expect(signals).not.toContain(field);
      }
      expect(signals).toEqual(expect.arrayContaining(['update', 'delete', 'apiToken']));
      expect(queries).toEqual(expect.arrayContaining(['data', 'managedPaths', 'state']));
      expect(queries).not.toContain('apiToken');
    });

    it('Should keep apiToken out of the params query, take apiUrl only at start, and register no subscribe signal (2.0)', async () => {
      const listingId = uuid4();
      const data = { id: uuid4(), listings: [{ id: listingId, name: 'Test Listing' }] };
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        data,
        apiUrl: 'https://api.example.test',
        apiToken: 'secret-token-value'
      });
      await sleep(5000);

      const params = await handle.query('params');
      expect(params).toMatchObject({ id: data.id, entityName: 'User', apiUrl: 'https://api.example.test' });
      expect(params).not.toHaveProperty('apiToken');
      expect(JSON.stringify(params)).not.toContain('secret-token-value');

      const child = getClient().workflow.getHandle(`Listing-${listingId}`);
      const childParams = await child.query('params');
      expect(childParams).toMatchObject({ id: listingId });
      expect(JSON.stringify(childParams)).not.toContain('secret-token-value');

      const meta = await handle.query('__temporal_workflow_metadata');
      const signals = (meta?.definition?.signalDefinitions ?? []).map((d) => d.name);
      for (const name of ['apiUrl', 'subscribe', 'unsubscribe']) {
        expect(signals).not.toContain(name);
      }
      // A signal with no handler changes nothing.
      await handle.signal('apiUrl', 'https://attacker.example.test');
      await sleep(500);
      expect(await handle.query('apiUrl')).toBe('https://api.example.test');

      await handle.signal('status', 'complete');
      await handle.result();
    });

    it('Should forward pause signal to child workflows', async () => {
      const listingId = uuid4();
      const data = {
        id: uuid4(),
        listings: [{ id: listingId, name: 'Test Listing' }]
      };
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        data
      });
      await sleep(5000);

      // Get the child workflow and verify it's also paused
      const client = getClient();
      const childHandle = await client.workflow.getHandle(`Listing-${listingId}`);
      expect(await childHandle.query('status')).toBe('running');

      // Pause the parent workflow
      await handle.signal('pause');
      await sleep(2500);

      // Verify parent workflow is paused
      const parentStatus = await handle.query('status');
      expect(parentStatus).toBe('paused');

      expect(await childHandle.query('status')).toBe('paused');

      // Clean up
      await handle.signal('cancel');
    });
  });

  describe('Child Workflow Management', () => {
    it('Should correctly manage one parent User and three child Listing workflows', async () => {
      // Initialize data for one User and three Listings
      const userId = uuid4();
      const listingIds = [uuid4(), uuid4(), uuid4()];
      const data = {
        id: userId,
        listings: listingIds.map((id) => ({ id, name: `Listing ${id}` }))
      };

      // Start the User workflow
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        data
      });

      // Ensure the parent User workflow is initialized with the correct normalized state
      const expectedInitialState = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      await sleep(5000);

      const state = await handle.query('state');
      expect(state).toEqual(expectedInitialState);

      // Start child Listing workflows for each listing
      const client = getClient();
      const childHandles = await Promise.all(listingIds.map((id) => client.workflow.getHandle(`Listing-${id}`)));

      // Ensure each child Listing workflow is initialized with the correct normalized state
      for (const [index, childHandle] of childHandles.entries()) {
        const listingState = await childHandle.query('state');
        expect(listingState.Listing).toEqual({
          [listingIds[index]]: { id: listingIds[index], name: `Listing ${listingIds[index]}` }
        });
      }

      // Update one of the listings in the User parent workflow
      data.listings[0].name = 'Updated Listing Name';
      await handle.signal('update', { data, entityName: 'User' });
      await sleep(5000);

      // Verify that the state in the User parent workflow is updated correctly
      const updatedState = await handle.query('state');
      expect(updatedState.Listing[listingIds[0]].name).toEqual('Updated Listing Name');

      // Verify that the updated state is also reflected in the child Listing workflow
      const updatedChildState = await childHandles[0].query('state');
      expect(updatedChildState.Listing[listingIds[0]].name).toEqual('Updated Listing Name');

      // Update another listing directly in the child workflow and check propagation back to the parent
      const newDirectUpdate = { id: listingIds[1], name: 'Direct Child Update' };
      await childHandles[1].signal('update', {
        data: newDirectUpdate,
        entityName: 'Listing',
        strategy: '$merge'
      });
      await sleep(2500);

      // Verify the parent was updated!
      const parentUpdatedState = await handle.query('state');
      expect(parentUpdatedState.Listing[listingIds[1]].name).toEqual('Direct Child Update');
    });

    it('Should propagate updates correctly with multiple child workflows', async () => {
      const data = {
        id: uuid4(),
        listings: [
          { id: uuid4(), name: 'Listing One' },
          { id: uuid4(), name: 'Listing Two' }
        ]
      };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });

      await sleep(2500);

      data.listings[1].name = 'Updated Listing Two';
      await handle.signal('update', { data, entityName: 'User' });

      await sleep(2500);

      const updatedState = await handle.query('state');
      expect(updatedState).toEqual(normalizeEntities(data, SchemaManager.getInstance().getSchema('User')));
    });

    it('Should handle recursive relationships between User and Listings correctly', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const listing2Id = uuid4();
      const photoId = uuid4();
      const photo2Id = uuid4();
      const likeId = uuid4();

      // Initial data for User with Listings, Photos, and Likes, forming a recursive structure
      const data = {
        id: userId,
        listings: [
          {
            id: listingId,
            user: userId,
            photos: [
              {
                id: photoId,
                user: userId,
                listing: listingId,
                likes: [{ id: likeId, user: userId, photo: photoId }]
              }
            ]
          },
          {
            id: listing2Id,
            user: userId
          }
        ]
      };

      // Start the User workflow
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        data
      });
      await sleep(5000);

      // Ensure the User workflow is initialized with the correct normalized state
      const expectedState = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      const state = await handle.query('state');
      expect(state).toEqual(expectedState);

      const client = getClient();

      // Verify Listing workflow state
      const listingHandle = await client.workflow.getHandle(`Listing-${listingId}`);
      const listingState = await listingHandle.query('state');
      expect(listingState).toEqual({
        ...omit(expectedState, 'User'),
        Listing: {
          [listingId]: {
            ...expectedState.Listing[listingId],
            user: userId
          }
        }
      });
      // Verify Listing2 workflow state
      const listing2Handle = await client.workflow.getHandle(`Listing-${listing2Id}`);
      const listing2State = await listing2Handle.query('state');
      expect(listing2State).toEqual({
        Listing: {
          [listing2Id]: {
            ...expectedState.Listing[listing2Id],
            user: userId
          }
        }
      });

      // Verify child Photo workflow state
      const photoHandle = await client.workflow.getHandle(`Photo-${photoId}`);
      const photoState = await photoHandle.query('state');
      expect(photoState.Photo).toEqual({
        [photoId]: {
          id: photoId,
          user: userId,
          listing: listingId,
          likes: [likeId]
        }
      });

      // Verify child Like workflow state
      const likeHandle = await client.workflow.getHandle(`Like-${likeId}`);
      const likeState = await likeHandle.query('state');
      expect(likeState.Like).toEqual({
        [likeId]: { id: likeId, user: userId, photo: photoId }
      });

      // Update Listing data and propagate to children
      expectedState.Listing[listingId].name = 'Updated Listing 1 Name';
      expectedState.Listing[listing2Id].name = 'Updated Listing 2 Name';
      let expectedData = limitRecursion(userId, 'User', expectedState);

      await handle.signal('update', {
        data: expectedData,
        entityName: 'User'
      });
      await sleep(5000);

      // Verify state update propagation in User
      const updatedState = await handle.query('state');
      expect(updatedState.Listing[listingId].name).toEqual('Updated Listing 1 Name');
      expect(updatedState.Listing[listing2Id].name).toEqual('Updated Listing 2 Name');

      // Verify the state update is reflected in the Listing child workflow
      let updatedListingState = await listingHandle.query('state');
      expect(updatedListingState.Listing[listingId].name).toEqual('Updated Listing 1 Name');

      let updatedListing2State = await listing2Handle.query('state');
      expect(updatedListing2State.Listing[listing2Id].name).toEqual('Updated Listing 2 Name');

      // Update one of the listings directly, and verify its state**
      const updatedListing2Data = {
        id: listing2Id,
        user: userId,
        name: 'Updated Listing2 Name',
        photos: [
          {
            id: photo2Id,
            user: userId,
            listing: listing2Id
          }
        ]
      };
      await listing2Handle.signal('update', {
        data: updatedListing2Data,
        entityName: 'Listing'
      });
      await sleep(5000);

      // Verify the state update in Listing2 workflow
      updatedListing2State = await listing2Handle.query('state');
      expect(updatedListing2State.Listing[listing2Id].name).toEqual('Updated Listing2 Name');

      // Verify it propagates up to the parent by checking parent state**
      const updatedUserState = await handle.query('state');
      expect(updatedUserState.Listing[listing2Id].name).toEqual('Updated Listing2 Name');

      // Verify both listings are still referenced in the state of the parent correctly**
      expect(updatedUserState.Listing).toHaveProperty(listingId);
      expect(updatedUserState.Listing).toHaveProperty(listing2Id);

      // Optionally, verify the full listing objects
      expect(updatedUserState.Listing[listingId]).toEqual(
        expect.objectContaining({
          id: listingId,
          user: userId,
          name: 'Updated Listing 1 Name'
        })
      );
      expect(updatedUserState.Listing[listing2Id]).toEqual(
        expect.objectContaining({
          id: listing2Id,
          user: userId,
          name: 'Updated Listing2 Name'
        })
      );
    });

    it('Should handle restarting child workflow after cancellation', async () => {
      const data = { id: uuid4(), listings: [{ id: uuid4(), name: 'Test Listing' }] };
      await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(5000);

      const client = getClient();
      const childHandle = await client.workflow.getHandle(`Listing-${data.listings[0].id}`);
      const firstRunId = (await childHandle.describe()).runId;
      await childHandle.cancel();
      await sleep(5000);

      const restartedChildHandle = await client.workflow.getHandle(`Listing-${data.listings[0].id}`);
      const secondRunId = (await restartedChildHandle.describe()).runId;
      const childState = await restartedChildHandle.query('state');

      expect(firstRunId).not.toEqual(secondRunId);
      expect(childState.Listing).toHaveProperty(data.listings[0].id);
    });

    it('Should cancel children upon parent cancellation', async () => {
      const data = { id: uuid4(), listings: [{ id: uuid4(), name: 'Test Listing' }] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(2500);

      expect(await handle.query('data')).toEqual(data);
      await handle.cancel();
      await sleep(2500);

      const client = getClient();
      const childHandle = await client.workflow.getHandle(`Listing-${data.listings[0].id}`);
      const { status: childStatus } = await childHandle.describe();
      expect(['CANCELLED', 'TERMINATED']).toContain(childStatus.name);
    });

    it('should cancel child workflow when parent updated and child is no longer referenced (explicit signal)', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const listingData = {
        id: listingId,
        name: 'Initial Listing'
      };
      const data = {
        id: userId,
        listings: [listingData]
      };

      // Start parent workflow with initial data
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data
      });
      await sleep(2500);

      // Verify child workflow exists
      const client = getClient();
      const childHandle = await client.workflow.getHandle(`Listing-${listingId}`);
      const { status: initialStatus } = await childHandle.describe();
      expect(initialStatus.name).toBe('RUNNING');

      // Update parent data to remove the listing
      data.listings = [];
      // 2.0: 'data' is no longer settable by signal; the workflow's explicit deleteListing signal removes the reference
      // through the same data proxy the old 'data' setter used.
      await handle.signal('deleteListing', { listingId });
      await sleep(2500);

      // Verify child workflow is canceled
      const { status: finalStatus } = await childHandle.describe();
      expect(['CANCELLED', 'TERMINATED']).toContain(finalStatus.name);

      // Verify parent state no longer contains the listing
      const parentState = await handle.query('state');
      expect(parentState.Listing).not.toHaveProperty(listingId);
    });

    it('Should handle completed child workflow and maintain state in the parent', async () => {
      const listing = { id: uuid4(), name: 'Test Listing' };
      const data = { id: uuid4(), listings: [listing] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(2500);

      const client = getClient();
      const childHandle = client.workflow.getHandle(`Listing-${data.listings[0].id}`);
      await childHandle.signal('status', 'completed');
      const childCompletedData = await childHandle.result();
      expect(childCompletedData).toEqual(listing);

      await sleep(2500);

      const parentData = await handle.query('data');
      expect(parentData).toEqual(data);
    });
  });

  describe('2.0.1 managed child fixes', () => {
    it('Should call processData with the workflow as this', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const data = { id: userId, listings: [{ id: listingId, name: 'Listing' }] };
      const handle = await execute(workflows.ShouldBindProcessData, { id: userId, entityName: 'User', data });
      const child = getClient().workflow.getHandle(`Listing-${listingId}`);

      const name = await waitFor(
        async () => (await child.query('state')).Listing?.[listingId]?.name,
        (value) => value === `Listing via ${userId}`
      );
      expect(name).toEqual(`Listing via ${userId}`);
      await handle.terminate('test done'); // also ends the child (parent close policy)
    });

    it('Should start the other children when one child ID already exists', async () => {
      const userId = uuid4();
      const [existingId, newId] = [uuid4(), uuid4()];
      const client = getClient();
      // A workflow already runs under the first listing's child ID.
      const existing = await client.workflow.start(workflows.ShouldExecuteStatefulChild, {
        taskQueue: 'test',
        workflowId: `Listing-${existingId}`,
        args: [{ id: existingId, entityName: 'Listing', data: { id: existingId, name: 'Already running' } }]
      });

      const data = {
        id: userId,
        listings: [
          { id: existingId, name: 'First' },
          { id: newId, name: 'Second' }
        ]
      };
      const handle = await execute(workflows.ShouldSkipExistingChild, { id: userId, entityName: 'User', data });

      const second = client.workflow.getHandle(`Listing-${newId}`);
      expect(
        await waitFor(
          () => statusOf(second),
          (status) => status === 'RUNNING'
        )
      ).toBe('RUNNING');
      expect((await existing.describe()).runId).toEqual(existing.firstExecutionRunId);
      expect((await handle.describe()).status.name).toBe('RUNNING');
      // Ending the parent also ends its child; the pre-existing workflow is not its child.
      for (const h of [handle, existing]) await h.terminate('test done');
    });

    it('children.strict: a child cancelled from outside is not started again', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const data = { id: userId, listings: [{ id: listingId, name: 'Listing' }] };
      const handle = await execute(workflows.ShouldUseStrictChildren, { id: userId, entityName: 'User', data });
      const child = getClient().workflow.getHandle(`Listing-${listingId}`); // the latest run
      expect(
        await waitFor(
          () => statusOf(child),
          (status) => status === 'RUNNING'
        )
      ).toBe('RUNNING');

      await child.cancel();
      expect(
        await waitFor(
          () => statusOf(child),
          (status) => status === 'CANCELLED'
        )
      ).toBe('CANCELLED');
      // Not started again: a restart would show a new run within a few seconds.
      expect(
        await waitFor(
          () => statusOf(child),
          (status) => status !== 'CANCELLED',
          4000
        )
      ).toBe('CANCELLED');
      await handle.terminate('test done');
    });

    it('children.strict: a child outlives its parent (ABANDON)', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const data = { id: userId, listings: [{ id: listingId, name: 'Listing' }] };
      const handle = await execute(workflows.ShouldUseStrictChildren, { id: userId, entityName: 'User', data });
      const child = getClient().workflow.getHandle(`Listing-${listingId}`);
      expect(
        await waitFor(
          () => statusOf(child),
          (status) => status === 'RUNNING'
        )
      ).toBe('RUNNING');

      await handle.terminate('test done');
      expect(
        await waitFor(
          () => statusOf(handle),
          (status) => status === 'TERMINATED'
        )
      ).toBe('TERMINATED');
      // Under TERMINATE the child would be terminated with its parent; under ABANDON it keeps running.
      expect(
        await waitFor(
          () => statusOf(child),
          (status) => status !== 'RUNNING',
          2000
        )
      ).toBe('RUNNING');
      await child.terminate('test done');
    });

    it('Should keep a change from a signal sent with the start (start data first)', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const client = getClient();
      const handle = await client.workflow.signalWithStart(workflows.ShouldLoadStartDataFirst, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, listings: [] } }],
        signal: 'update',
        signalArgs: [
          { data: { id: userId, listings: [{ id: listingId, name: 'From the signal' }] }, entityName: 'User' }
        ]
      });

      const child = client.workflow.getHandle(`Listing-${listingId}`);
      expect(
        await waitFor(
          () => statusOf(child),
          (status) => status === 'RUNNING'
        )
      ).toBe('RUNNING');
      const state = await handle.query('state');
      expect(state.User[userId].listings).toEqual([listingId]);
      expect(state.Listing[listingId].name).toEqual('From the signal');
      await handle.terminate('test done');
    });

    it('Should run execute for a change made by a signal sent with the start (no lost wake-up)', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const client = getClient();
      const handle = await client.workflow.signalWithStart(workflows.ShouldRunExecuteAfterEarlySignal, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, listings: [] } }],
        signal: 'update',
        signalArgs: [
          { data: { id: userId, listings: [{ id: listingId, name: 'From the signal' }] }, entityName: 'User' }
        ]
      });

      const user = await waitFor(
        async () => (await handle.query('state')).User?.[userId],
        (value) => value?.seen === 1
      );
      expect(user).toMatchObject({ listings: [listingId], seen: 1 });
      await handle.terminate('test done');
    });

    it('Should run an action sent with the start on the start data (update-with-start)', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const client = getClient();
      const startWorkflowOperation = new WithStartWorkflowOperation(workflows.ShouldLoadStartDataFirst, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        workflowIdConflictPolicy: 'FAIL',
        args: [{ id: userId, entityName: 'User', data: { id: userId, name: 'Start', listings: [] } }]
      });
      const result = await client.workflow.executeUpdateWithStart('addListing', {
        args: [{ id: listingId, name: 'From the action' }],
        startWorkflowOperation
      });
      expect(result).toEqual({ count: 1 });
      const handle = await startWorkflowOperation.workflowHandle();

      const child = client.workflow.getHandle(`Listing-${listingId}`);
      expect(
        await waitFor(
          () => statusOf(child),
          (status) => status === 'RUNNING'
        )
      ).toBe('RUNNING');
      const state = await handle.query('state');
      expect(state.User[userId]).toMatchObject({ name: 'Start', listings: [listingId] });
      await handle.terminate('test done');
    });
  });

  describe('2.0.1 loop', () => {
    const timersStarted = async (handle) =>
      (await handle.fetchHistory()).events.filter((event) => !!event.timerStartedEventAttributes).length;

    it('Should run each step of a state-machine execute() without sleeping', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldStepWithoutSleeping, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, step: 0 } }]
      });

      const step = await waitFor(
        async () => (await handle.query('state')).User?.[userId]?.step,
        (value) => value === 3
      );
      expect(step).toBe(3);
      expect(await timersStarted(handle)).toBe(0);
      await handle.terminate('test done');
    });

    it('Should still yield when execute() leaves changes on every pass', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldYieldOnRunawayChanges, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, step: 0 } }]
      });
      // maxImmediatePasses (10) passes, then a short timer, again and again.
      const progress = await waitFor(
        async () => ({ step: (await handle.query('state')).User[userId].step, timers: await timersStarted(handle) }),
        (value) => value.timers >= 2 && value.step >= 20
      );
      expect(progress.timers).toBeGreaterThanOrEqual(2);
      expect(progress.step).toBeGreaterThanOrEqual(20);
      expect((await handle.describe()).status.name).toBe('RUNNING');
      await handle.terminate('test done');
    });
  });

  describe('2.0.1 review fixes', () => {
    it('Should run execute() once per change the loop applies itself', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldExecuteOncePerChange, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, name: 'a' } }]
      });
      expect(
        await waitFor(
          () => handle.query('iteration'),
          (iteration) => iteration >= 1
        )
      ).toBe(1);
      expect(await handle.query('passes')).toBe(1);

      await handle.signal('update', { data: { id: userId, name: 'b' }, entityName: 'User' });
      expect(
        await waitFor(
          () => handle.query('iteration'),
          (iteration) => iteration >= 2
        )
      ).toBe(2);
      expect(await handle.query('passes')).toBe(2);
      await handle.terminate('test done');
    });
  });

  describe('2.0.1 review fixes: self wake-up', () => {
    it('Should count a wake-up set by execute() toward the immediate-pass guard', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldYieldOnSelfWakeUp, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId } }]
      });
      // 12 passes, 11 of them woken by execute() itself: a short timer after passes 5 and 10 (maxImmediatePasses 5).
      expect(
        await waitFor(
          () => handle.query('passes'),
          (passes) => passes >= 12
        )
      ).toBe(12);
      const { events } = await handle.fetchHistory();
      expect(events.filter((event) => !!event.timerStartedEventAttributes)).toHaveLength(2);
      expect((await handle.describe()).status.name).toBe('RUNNING');
      await handle.terminate('test done');
    });
  });

  describe('2.0.1 replay of 2.0.0 histories', () => {
    // Histories recorded on 2.0.0 (57ff7e1) with src/tests/testWorkflows/ShouldReplay200Histories.ts. 2.0.1 changes the
    // commands these runs issue, so it must replay them with 2.0.0's behaviour (Temporal patched(PATCH_2_0_1)). Forcing
    // one of these gates to the 2.0.1 path fails at least the replays named (checked by mutation, reviews 4 and 5):
    //   the 2.5 s sleep after a pass that leaves changes: Steps, ParentChild, UwsChild;
    //   dispatch order; managed paths on first need: ParentSignalWithStart (2.0.0 drops the signal's listing);
    //   an action applies queued changes first: Parent, Race, Uws;
    //   the wake-up consumed after the wait, not before: Race, StatefulTimer, TokenLoad;
    //   the StatefulWorkflow wake-up gates together (after the wait, after processState, the immediate pass):
    //   StatefulTimer, TokenLoad;
    //   pendingUpdate and the data reload after an apiToken change: TokenLoad;
    //   the base Workflow loop's pendingUpdate gate: Base, BaseTimer;
    //   the base Workflow loop's four wake-up gates, only together: BaseTimer.
    // Not caught, because on its own each changes no 2.0.0 command here: the memo setter's gate (2.0.0 drops a wake-up
    // set during execute(), the only place the two paths differ), processState's single wait, the clear after
    // processState, the immediate pass, and each base Workflow loop wake-up gate alone.
    const loadHistory = (file: string) =>
      historyFromJSON(JSON.parse(fs.readFileSync(path.resolve(__dirname, `fixtures/histories/${file}.json`), 'utf8')));
    const replay = async (files: string[]) => {
      const results = [];
      for await (const result of Worker.runReplayHistories(
        { workflowsPath: path.resolve(__dirname, './testWorkflows') },
        files.map((file) => ({ workflowId: file, history: loadHistory(file) }))
      )) {
        results.push({ workflowId: result.workflowId, error: result.error?.message });
      }
      return results;
    };
    const patchMarkers = (file: string) =>
      loadHistory(file).events.filter(
        (event) =>
          event.markerRecordedEventAttributes?.markerName === 'core_patch' &&
          Object.values(event.markerRecordedEventAttributes.details ?? {})
            .flatMap((payloads) => payloads.payloads ?? [])
            .some((payload) =>
              Buffer.from(payload.data ?? [])
                .toString('utf8')
                .includes(PATCH_2_0_1)
            )
      ).length;

    const histories200 = [
      'Steps',
      'Passes',
      'Parent',
      'ParentChild',
      'ParentSignalWithStart',
      'Memo',
      'Base',
      'Uws',
      'UwsChild',
      'Token',
      'Race',
      'Block',
      'BaseTimer',
      'StatefulTimer',
      'TokenLoad'
    ].map((name) => `2.0.0-ShouldReplay200${name}`);

    it('Should replay 2.0.0 histories without a nondeterminism error', async () => {
      for (const file of histories200) {
        expect(patchMarkers(file)).toBe(0);
      }
      expect(await replay(histories200)).toEqual(histories200.map((workflowId) => ({ workflowId, error: undefined })));
    });

    it('Should replay 2.0.1 histories, with the patch marker where it was recorded', async () => {
      // Recorded on the 2.0.1 branch after the third review's fixes: they pin where patched(PATCH_2_0_1) is called and
      // the 2.0.1 path's commands for an action during state processing and an action that waits for a signal.
      const histories201 = ['Race', 'Block'].map((name) => `2.0.1-ShouldReplay200${name}`);
      for (const file of histories201) {
        expect(patchMarkers(file)).toBe(1);
      }
      expect(await replay(histories201)).toEqual(histories201.map((workflowId) => ({ workflowId, error: undefined })));
    });

    it('Should take the 2.0.1 path in a new run', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldReplay200Steps, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, step: 0 } }]
      });

      const step = await waitFor(
        async () => (await handle.query('state')).User?.[userId]?.step,
        (value) => value === 2
      );
      expect(step).toBe(2);
      const { events } = await handle.fetchHistory();
      expect(events.filter((event) => !!event.timerStartedEventAttributes)).toHaveLength(0);
      const markers = events.filter((event) => event.markerRecordedEventAttributes?.markerName === 'core_patch');
      expect(markers).toHaveLength(1);
      const details = Object.values(markers[0].markerRecordedEventAttributes.details ?? {})
        .flatMap((payloads) => payloads.payloads ?? [])
        .map((payload) => Buffer.from(payload.data ?? []).toString('utf8'))
        .join(' ');
      expect(details).toContain(PATCH_2_0_1);
      await handle.terminate('test done');
    });
  });

  describe('2.0.1 second review', () => {
    it("Should propagate a child's own write to its parent when the parent's update arrives meanwhile", async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const client = getClient();
      const handle = await client.workflow.start(workflows.ShouldReceiveChildOwnWrite, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, listings: [{ id: listingId, name: 'First' }] } }]
      });
      const child = client.workflow.getHandle(`Listing-${listingId}`);
      // The child has written `status` (queued) and is waiting in execute().
      expect(
        await waitFor(
          () => child.query('phase'),
          (phase) => phase === 'waiting'
        )
      ).toBe('waiting');

      await handle.signal('update', {
        data: { id: userId, listings: [{ id: listingId, name: 'Renamed' }] },
        entityName: 'User'
      });

      const listing = await waitFor(
        async () => (await handle.query('state')).Listing?.[listingId],
        (value) => value?.name === 'Renamed' && value?.status === 'working'
      );
      expect(listing).toMatchObject({ name: 'Renamed', status: 'working' });
      expect((await child.query('state')).Listing[listingId]).toMatchObject({ name: 'Renamed', status: 'working' });
      await handle.terminate('test done'); // also ends the child (parent close policy)
    });

    it('Should not run execute() while an action sent with the start runs', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const client = getClient();
      const startWorkflowOperation = new WithStartWorkflowOperation(workflows.ShouldNotExecuteDuringAction, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        workflowIdConflictPolicy: 'FAIL',
        args: [{ id: userId, entityName: 'User', data: { id: userId, listings: [{ id: listingId, name: 'L' }] } }]
      });
      const result = await client.workflow.executeUpdateWithStart('slowAction', { args: [{}], startWorkflowOperation });
      expect(result).toEqual({ done: true });
      const handle = await startWorkflowOperation.workflowHandle();

      const seen = await waitFor(
        () => handle.query('seen'),
        (value) => value.length > 0
      );
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.filter((pass) => pass.inAction)).toEqual([]);
      await handle.terminate('test done');
    });

    it('Should run an action while another action waits for it', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldRunDependentActions, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, name: 'Start' } }]
      });
      try {
        await waitFor(
          () => handle.query('state'),
          (state) => !!state?.User?.[userId]
        );
        const submitted = handle.executeUpdate('submit', { args: [{}] });
        submitted.catch(() => undefined);
        expect(
          await waitFor(
            () => handle.query('submitting'),
            (value) => value === true
          )
        ).toBe(true);

        const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve('timed out'), ms));
        expect(await Promise.race([handle.executeUpdate('approve', { args: [{}] }), timeout(10000)])).toEqual({
          approved: true
        });
        expect(await Promise.race([submitted, timeout(5000)])).toEqual({ submitted: true });
        const state = await waitFor(
          () => handle.query('state'),
          (value) => value.User[userId].status === 'submitted'
        );
        expect(state.User[userId].status).toBe('submitted');
      } finally {
        await handle.terminate('test done');
      }
    });
    it('Should apply the start data as a subclass constructor left it', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldKeepConstructorDefaults, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId } }]
      });
      const user = await waitFor(
        async () => (await handle.query('state')).User?.[userId],
        (value) => value?.name === 'Default name',
        5000
      );
      expect(user).toEqual({ id: userId, name: 'Default name' });
      await handle.terminate('test done');
    });

    it('Should idle after execute() writes a memo property, and wake for its signal', async () => {
      const userId = uuid4();
      const started = await getClient().workflow.start(workflows.ShouldIdleAfterMemoWrite, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId } }]
      });
      const handle = getClient().workflow.getHandle(`User-${userId}`); // the latest run
      const first = await waitFor(
        () => handle.query('passes'),
        (passes) => passes >= 1
      );
      expect(first).toBeGreaterThanOrEqual(1);
      // Nothing wakes the loop now: it must not run again (it used to run pass after pass and continue-as-new).
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await handle.query('passes')).toBe(first);
      expect((await handle.describe()).runId).toBe(started.firstExecutionRunId);

      await handle.signal('note', 'hello');
      expect(
        await waitFor(
          () => handle.query('passes'),
          (passes) => passes > first
        )
      ).toBe(first + 1);
      expect(await handle.query('note')).toBe('hello');
      await handle.terminate('test done');
    });

    it('Should step through a large state without a workflow task hitting the deadlock timeout', async () => {
      const userId = uuid4();
      // About 100 ms a pass on 20,000 entities: 10 passes a task take about 1 s; 100 (the old guard) took about 10 s,
      // past Temporal's 5 s deadlock timeout, and the first workflow task failed with TMPRL1101 on every retry.
      const limit = 110;
      const listings = Array.from({ length: 20000 }, (_, i) => ({
        id: `l${i}`,
        name: `Listing ${i}`
      }));
      const handle = await getClient().workflow.start(workflows.ShouldStepThroughLargeState, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, step: 0, limit, listings } }]
      });
      try {
        const failedTasks = async () =>
          (await handle.fetchHistory()).events
            .filter((event) => !!event.workflowTaskFailedEventAttributes)
            .map((event) => event.workflowTaskFailedEventAttributes.failure?.message);
        const done = await waitFor(
          // A query fails while workflow tasks fail, so read the failures first.
          async () => ({ failed: await failedTasks(), step: await handle.query('step').catch(() => undefined) }),
          (value) => value.failed.length > 0 || value.step === limit,
          60000,
          1000
        );
        expect(done).toEqual({ failed: [], step: limit });
      } finally {
        await handle.terminate('test done');
      }
    });

    it('children.strict: should keep managing its children after continue-as-new, and start one for a re-added entity', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const client = getClient();
      const started = await client.workflow.start(workflows.ShouldManageStrictChildrenAfterContinueAsNew, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, listings: [{ id: listingId, name: 'First' }] } }]
      });
      const parent = client.workflow.getHandle(`User-${userId}`); // the latest run
      const child = client.workflow.getHandle(`Listing-${listingId}`);
      try {
        expect(
          await waitFor(
            () => statusOf(child),
            (status) => status === 'RUNNING'
          )
        ).toBe('RUNNING');
        const childRunId = (await child.describe()).runId;

        await parent.signal('goCan');
        expect(
          await waitFor(
            async () => (await parent.describe()).runId,
            (runId) => runId !== started.firstExecutionRunId
          )
        ).not.toBe(started.firstExecutionRunId);

        // A rename reaches the child the previous run started.
        await parent.signal('update', {
          data: { id: userId, listings: [{ id: listingId, name: 'Renamed after continue-as-new' }] },
          entityName: 'User'
        });
        const renamed = await waitFor(
          async () => (await child.query('state')).Listing?.[listingId]?.name,
          (name) => name === 'Renamed after continue-as-new'
        );
        expect(renamed).toBe('Renamed after continue-as-new');
        expect((await child.describe()).runId).toBe(childRunId);

        // Deleting the entity cancels it.
        await parent.signal('delete', { data: { id: listingId }, entityName: 'Listing' });
        expect(
          await waitFor(
            () => statusOf(child),
            (status) => status === 'CANCELLED'
          )
        ).toBe('CANCELLED');

        // Added again, it gets a new child (ALLOW_DUPLICATE_FAILED_ONLY; REJECT_DUPLICATE refused it for good).
        await parent.signal('update', {
          data: { id: userId, listings: [{ id: listingId, name: 'Again' }] },
          entityName: 'User'
        });
        const again = await waitFor(
          async () => {
            const { runId, status } = await child.describe();
            return { newRun: runId !== childRunId, status: status.name };
          },
          (value) => value.newRun && value.status === 'RUNNING'
        );
        expect(again).toEqual({ newRun: true, status: 'RUNNING' });
      } finally {
        for (const handle of [parent, child]) await handle.terminate('test done').catch(() => undefined);
      }
    });

    it('Should load the data again for an apiToken changed while execute() runs', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldReloadForTokenChangedDuringExecute, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId }, apiToken: 'old' }]
      });
      try {
        expect(
          await waitFor(
            () => handle.query('phase'),
            (phase) => phase === 'waiting'
          )
        ).toBe('waiting');
        expect(await handle.query('loadedWith')).toBe('old');

        await handle.signal('apiToken', 'new');
        const loaded = await waitFor(
          async () => ({ loads: await handle.query('loads'), loadedWith: await handle.query('loadedWith') }),
          (value) => value.loads >= 2
        );
        expect(loaded).toEqual({ loads: 2, loadedWith: 'new' });
      } finally {
        await handle.terminate('test done');
      }
    });
  });

  describe('Error Handling and Recovery', () => {
    it('Should handle invalid state query by returning error', async () => {
      const userId = uuid4();
      const handle = await execute(workflows.ShouldExecuteStateful, { id: userId, entityName: 'User', state: {} });
      await sleep();

      try {
        await handle.query('invalidState');
        fail('Expected an error for invalid state query');
      } catch (e) {
        expect(e.message).toContain('did not register a handler');
      }
    });

    it('Should recover from signal errors and maintain state integrity', async () => {
      const userId = uuid4();
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        state: { User: { [userId]: { id: userId, name: 'Initial' } } }
      });
      await sleep();

      try {
        await handle.signal('update', { data: null, entityName: 'User' }); // Invalid data
      } catch (e) {
        expect(e.message).toContain('Invalid data');
      }
      await sleep();
      const state = await handle.query('state');
      expect(state.User[userId]).toHaveProperty('name', 'Initial');
    });
  });

  describe('Performance and Scalability', () => {
    it('Should handle rapid succession of updates correctly', async () => {
      const data = { id: uuid4(), listings: [{ id: uuid4(), name: 'Listing' }] };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(5000);

      for (let i = 0; i < 5; i++) {
        data.listings[0].name = `Update-${i}`;
        await handle.signal('update', { data, entityName: 'User' });
      }

      await sleep(5000);

      const finalState = await handle.query('state');
      expect(finalState).toEqual(normalizeEntities(data, SchemaManager.getInstance().getSchema('User')));
    });

    it('Should handle a high volume of state changes without degradation', async () => {
      const userId = uuid4();
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: { id: userId, name: 'Initial' }
      });
      await sleep();

      const updates = Array.from({ length: 50 }, (_, i) => ({
        id: userId,
        name: `Update-${i}`
      }));

      for (const update of updates) {
        await handle.signal('update', { data: update, entityName: 'User' });
      }

      await sleep();
      const finalState = await handle.query('state');
      expect(finalState.User[userId].name).toEqual('Update-49');
    });

    it('Should manage circular relationships without causing infinite loops', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const data = {
        id: userId,
        listings: [{ id: listingId, content: 'Hello World', user: userId }]
      };
      const handle = await execute(workflows.ShouldExecuteStateful, { id: data.id, entityName: 'User', data });
      await sleep(2500);

      const initialState = await handle.query('state');
      expect(initialState).toEqual(normalizeEntities(data, SchemaManager.getInstance().getSchema(`User`)));

      data.listings[0].content = 'Updated Content';
      const client = getClient();
      const childHandle = await client.workflow.getHandle(`Listing-${listingId}`);
      await childHandle.signal('update', { data: data.listings[0], entityName: 'Listing' });

      await sleep(2500);

      const parentData = await handle.query('state');
      expect(parentData.Listing[data.listings[0].id].content).toEqual('Updated Content');
    });
  });

  describe('Schema and Data Integrity', () => {
    it('Should handle circular references correctly when updating nested entities', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const photoId = uuid4();
      const likeId = uuid4();

      // Circular data structure where a user likes a photo that belongs to them via a listing
      const data = {
        id: userId,
        listings: [
          {
            id: listingId,
            user: userId,
            photos: [
              { id: photoId, user: userId, listing: listingId, likes: [{ id: likeId, user: userId, photo: photoId }] }
            ]
          }
        ]
      };

      // Start User workflow
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: data.id,
        entityName: 'User',
        data
      });
      await sleep(5000);

      // Verify the User workflow is initialized correctly with normalized state
      const expectedInitialState = normalizeEntities(data, SchemaManager.getInstance().getSchema('User'));
      const state = await handle.query('state');
      expect(state).toEqual(expectedInitialState);

      // Start child Listing and Like workflows
      const client = getClient();
      const likeHandle = await client.workflow.getHandle(`Like-${likeId}`);

      // Update the Like entity directly in the child workflow
      await likeHandle.signal('update', {
        data: { id: likeId, user: userId, newField: 'direct update' },
        entityName: 'Like'
      });
      await sleep(5000);

      // Verify that the state in the parent User workflow is updated correctly
      const parentUpdatedState = await handle.query('state');
      expect(parentUpdatedState.Like[likeId].newField).toEqual('direct update');
    }, 30000);
  });

  describe('getCompositeKey', () => {
    it('should generate a composite key from single-level attributes', () => {
      const entity = {
        id: '123',
        type: 'abc'
      };
      const idAttributes = ['id', 'type'];

      const compositeKey = getCompositeKey(entity, idAttributes);
      expect(compositeKey).toBe('123-abc');
    });

    it('should generate a composite key from nested attributes', () => {
      const entity = {
        user: {
          id: '123',
          type: 'abc'
        }
      };
      const idAttributes = ['user.id', 'user.type'];

      const compositeKey = getCompositeKey(entity, idAttributes);
      expect(compositeKey).toBe('123-abc');
    });

    it('should generate a composite key from mixed attributes', () => {
      const entity = {
        id: '123',
        details: {
          type: 'abc'
        }
      };
      const idAttributes = ['id', 'details.type'];

      const compositeKey = getCompositeKey(entity, idAttributes);
      expect(compositeKey).toBe('123-abc');
    });

    it('should handle missing attributes gracefully', () => {
      const entity = {
        id: '123'
      };
      const idAttributes = ['id', 'type'];

      const compositeKey = getCompositeKey(entity, idAttributes);
      expect(compositeKey).toBe('123-');
    });

    it('should handle empty idAttributes array', () => {
      const entity = {
        id: '123',
        type: 'abc'
      };
      const idAttributes: string[] = [];

      const compositeKey = getCompositeKey(entity, idAttributes);
      expect(compositeKey).toBe('');
    });
  });

  describe('Data Proxy Functionality', () => {
    it('Should handle data proxy getter and setter correctly', async () => {
      const userId = uuid4();
      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: { id: userId, someProp: 'initial value' }
      });
      await sleep();

      // Test getting value through proxy
      const initialValue = await handle.query('getDataProxyValue');
      expect(initialValue).toEqual('initial value');

      // Test setting value through proxy
      const testValue = 'test value';
      await handle.signal('setDataProxyValue', testValue);
      await sleep();

      // Test getting value through proxy
      const retrievedValue = await handle.query('getDataProxyValue');
      expect(retrievedValue).toEqual(testValue);

      // Verify state is updated correctly
      const state = await handle.query('state');
      expect(state.User[userId].someProp).toEqual(testValue);
    });

    it('Should handle nested entity getter and setter correctly', async () => {
      const userId = uuid4();
      const listingId = uuid4();
      const initialData = {
        id: userId,
        listings: [{ id: listingId, name: 'Initial Listing Name' }]
      };

      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: initialData
      });
      await sleep(2500);

      // Test getting nested value through proxy
      const initialName = await handle.query('getNestedListingName', listingId);
      expect(initialName).toEqual('Initial Listing Name');

      // Test setting nested value through proxy
      const newName = 'Updated Listing Name';
      await handle.signal('updateNestedListingName', { listingId, newName });
      await sleep(2500);

      // Test getting updated nested value
      const updatedName = await handle.query('getNestedListingName', listingId);
      expect(updatedName).toEqual(newName);

      // Verify state is updated correctly
      const state = await handle.query('state');
      expect(state.Listing[listingId].name).toEqual(newName);
    });

    it('Should handle deleting a listing from nested array through data proxy', async () => {
      const userId = uuid4();
      const listingId1 = uuid4();
      const listingId2 = uuid4();
      const initialData = {
        id: userId,
        listings: [
          { id: listingId1, name: 'Listing One' },
          { id: listingId2, name: 'Listing Two' }
        ]
      };

      const handle = await execute(workflows.ShouldExecuteStateful, {
        id: userId,
        entityName: 'User',
        data: initialData
      });
      await sleep(2500);

      // Verify initial state
      const initialState = await handle.query('state');
      expect(initialState.Listing).toHaveProperty(listingId1);
      expect(initialState.Listing).toHaveProperty(listingId2);

      // Delete listing through proxy
      await handle.signal('deleteListing', { listingId: listingId1 });
      await sleep(2500);

      // Verify listing was removed
      const updatedState = await handle.query('state');
      expect(updatedState.Listing).not.toHaveProperty(listingId1);
      expect(updatedState.Listing).toHaveProperty(listingId2);

      // Verify parent workflow's listings array was updated
      const parentListings = await handle.query('data');
      expect(parentListings.listings).toHaveLength(1);
      expect(parentListings.listings[0].id).toEqual(listingId2);

      // Verify relationships were properly invalidated
      const client = getClient();
      const childHandle = await client.workflow.getHandle(`Listing-${listingId1}`);
      const { status } = await childHandle.describe();
      expect(['CANCELLED', 'TERMINATED']).toContain(status.name);
    });
  });

  describe('2.0.1 third review', () => {
    const timeout = (ms: number) => new Promise((resolve) => setTimeout(() => resolve(`timed out after ${ms} ms`), ms));

    it('Should return an action while another action waits for a signal', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldNotBlockBehindWaitingAction, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId, name: 'Start' } }]
      });
      try {
        await waitFor(
          () => handle.query('state'),
          (state) => !!state?.User?.[userId]
        );
        // submit() writes state, then waits for a signal that comes only after ping() returns.
        const submitted = handle.executeUpdate('submit', { args: [{}] });
        submitted.catch(() => undefined);
        expect(
          await waitFor(
            () => handle.query('submitting'),
            (value) => value === true
          )
        ).toBe(true);

        expect(await Promise.race([handle.executeUpdate('ping', { args: [{}] }), timeout(8000)])).toEqual({
          pong: true
        });
        await handle.signal('approveSignal');
        expect(await Promise.race([submitted, timeout(8000)])).toEqual({ submitted: true });
        const state = await waitFor(
          () => handle.query('state'),
          (value) => value.User[userId].status === 'submitted'
        );
        expect(state.User[userId].status).toBe('submitted');
      } finally {
        await handle.terminate('test done');
      }
    });

    it('Should not start execute() while an action that arrived during state processing runs', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldNotStartExecuteDuringAction, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId } }]
      });
      try {
        await waitFor(
          () => handle.query('state'),
          (state) => !!state?.User?.[userId]
        );
        // The 'updated' listener sleeps 3 s inside state processing; the action arrives during it.
        await handle.signal('update', { data: { id: userId, slow: true }, entityName: 'User', sync: false });
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(await Promise.race([handle.executeUpdate('act', { args: [{}] }), timeout(15000)])).toEqual({
          done: true
        });
        const seen = await waitFor(
          () => handle.query('seen'),
          (value: any[]) => value.some((pass) => pass.phase === 'end'),
          10000
        );
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.filter((pass) => pass.inAction || pass.actionRunning)).toEqual([]);
      } finally {
        await handle.terminate('test done');
      }
    });

    it('Should save a memo property written by a custom signal', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldSaveMemoWrittenBySignal, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId } }]
      });
      try {
        await waitFor(
          () => handle.query('executes'),
          (executes) => executes >= 1
        );
        // Idle now; only the custom signal's memo write can make the loop save the memo.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await handle.signal('setNote', 'hello');
        const note = await waitFor(
          async () => ((await getMemo(handle)) as any).properties?.note,
          (value) => value === 'hello',
          5000
        );
        expect(note).toBe('hello');
      } finally {
        await handle.terminate('test done');
      }
    });
  });

  describe('2.0.1 fourth review', () => {
    const timeout = (ms: number) => new Promise((resolve) => setTimeout(() => resolve(`timed out after ${ms} ms`), ms));

    it('Should return the last action while a waiting action arrives during its state processing', async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldReturnLastActionDuringProcessing, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId } }]
      });
      try {
        await waitFor(
          () => handle.query('execs'),
          (execs: any[]) => execs.length >= 1
        );
        // first() writes `slow`; applying it runs an 'updated' listener that sleeps 3 s. waiter() arrives 0.7 s in
        // and waits for a signal that comes only after first() returns.
        const started = Date.now();
        const first = handle.executeUpdate('first', { args: [{}] });
        first.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 700));
        const waiter = handle.executeUpdate('waiter', { args: [{}] });
        waiter.catch(() => undefined);

        expect(await Promise.race([first, timeout(8000)])).toEqual({ first: true });
        expect(Date.now() - started).toBeLessThan(8000);
        await handle.signal('goSignal');
        expect(await Promise.race([waiter, timeout(8000)])).toEqual({ waiter: true });
        const execs = await waitFor(
          () => handle.query('execs'),
          (value: any[]) => value.some((pass) => pass.w === 1)
        );
        expect(execs.filter((pass) => pass.actionsRunning > 0)).toEqual([]);
      } finally {
        await handle.terminate('test done');
      }
    });

    it("Should apply an action's writes when it returns while another action waits", async () => {
      const userId = uuid4();
      const handle = await getClient().workflow.start(workflows.ShouldApplyWritesOfActionReturningWhileAnotherWaits, {
        taskQueue: 'test',
        workflowId: `User-${userId}`,
        args: [{ id: userId, entityName: 'User', data: { id: userId } }]
      });
      try {
        await waitFor(
          () => handle.query('execs'),
          (execs: any[]) => execs.length >= 1
        );
        // waiter() waits for a signal; the loop is idle. writer() writes and returns without an await.
        const waiter = handle.executeUpdate('waiter', { args: [{}] });
        waiter.catch(() => undefined);
        expect(
          await waitFor(
            () => handle.query('waiting'),
            (value) => value === true
          )
        ).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(await Promise.race([handle.executeUpdate('writer', { args: [{}] }), timeout(8000)])).toEqual({
          written: true
        });
        // Applied when writer() returned, while waiter() still runs.
        expect((await handle.query('state')).User?.[userId]?.flag).toBe(1);

        await handle.signal('goSignal');
        expect(await Promise.race([waiter, timeout(8000)])).toEqual({ waiter: true });
        const execs = await waitFor(
          () => handle.query('execs'),
          (value: any[]) => value.some((pass) => pass.flag === 1)
        );
        expect(execs.filter((pass) => pass.actionsRunning > 0)).toEqual([]);
      } finally {
        await handle.terminate('test done');
      }
    });
  });
});
