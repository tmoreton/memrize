import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { extractWithBedrock } from '../src/consolidation-model.js';
import { handler, sweep } from '../src/consolidation-worker.js';

const now = Date.UTC(2026, 4, 11, 7);
const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
function entry(n) {
  const userId = uid(n), profileId = uid(n + 1000);
  return { pk: 'CONSOLIDATION', sk: userId + '#' + profileId, userId, profileId };
}

function fixture(rows, { archived = [], pageSize = 25 } = {}) {
  let checkpoint;
  const queries = [], reads = [];
  const client = { async send({ input, constructor }) {
    assert.equal(input.TableName, 'qa');
    if (constructor.name === 'GetCommand') {
      assert.equal(input.ConsistentRead, true);
      if (input.Key.pk === 'CONSOLIDATION_JOB') return { Item: checkpoint };
      reads.push(input.Key);
      const id = input.Key.sk.split('#')[1];
      return { Item: { id, ...(archived.includes(id) && { archivedAt: 1 }) } };
    }
    if (constructor.name === 'QueryCommand') {
      assert.deepEqual(input.ExpressionAttributeValues, { ':pk': 'CONSOLIDATION' });
      assert.equal(input.ConsistentRead, true);
      queries.push(input.ExclusiveStartKey);
      const start = input.ExclusiveStartKey?.sk ?? '';
      const remaining = rows.filter(item => item.sk > start);
      const Items = remaining.slice(0, Math.min(pageSize, input.Limit));
      return { Items, ...(Items.length < remaining.length &&
        { LastEvaluatedKey: { pk: 'CONSOLIDATION', sk: Items.at(-1).sk } }) };
    }
    assert.equal(constructor.name, 'PutCommand');
    assert.equal(input.Item.pk, 'CONSOLIDATION_JOB');
    assert.equal(input.ConditionExpression, input.ExpressionAttributeValues ? '#rev = :rev' : 'attribute_not_exists(sk)');
    if (checkpoint?.revision !== input.ExpressionAttributeValues?.[':rev']) {
      throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
    }
    checkpoint = input.Item;
    return {};
  } };
  return { reads, queries, tick: (run, options = {}) => sweep({ table: 'qa', client, remaining: () => 720000, run, now, ...options }) };
}

test('nightly worker isolates profiles, skips malformed and archived enrollments and continues after failures', async () => {
  const rows = [entry(1), { ...entry(2), userId: uid(3) }, entry(3), entry(4), entry(5)];
  const { tick, reads, queries } = fixture(rows, { archived: [rows[2].profileId], pageSize: 2 });
  const calls = [];
  const run = async (store, profileId, { scheduled, extract }) => {
    assert.equal(scheduled, true);
    assert.equal(extract, extractWithBedrock);
    calls.push([store.pk, profileId]);
    if (profileId === rows[3].profileId) throw new Error('Synthetic failure');
    return { pending: calls.length === 1 ? 7 : 0 };
  };
  assert.deepEqual(await tick(run), { processed: 2, failed: 1, skipped: 2 });
  assert.deepEqual(calls, [0, 0, 3, 4].map(i => ['USER#' + rows[i].userId, rows[i].profileId]));
  assert.deepEqual(reads, [0, 2, 3, 4].map(i => ({ pk: 'USER#' + rows[i].userId, sk: 'PROFILE#' + rows[i].profileId })));
  assert.deepEqual(queries.map(key => key?.sk), [undefined, rows[1].sk, rows[3].sk]);
  await tick(run, { now: now + 86400000 - 1 });
  assert.equal(queries.length, 3);
  assert.deepEqual(await tick(run, { now: now + 86400000 }), { processed: 2, failed: 1, skipped: 2 });
});

test('continuations respect the Lambda time budget and batch ceiling, even under duplicate delivery', async () => {
  const { tick, queries } = fixture([entry(1), entry(2)]);
  let remaining = 720000, calls = 0;
  const run = async () => { remaining = 90000; calls++; return { pending: 1 }; };
  await Promise.all([tick(run, { remaining: () => remaining }), tick(run, { remaining: () => remaining })]);
  assert.equal(calls, 1);
  assert.deepEqual(await tick(run), { processed: 1, failed: 0, skipped: 0 });
  assert.equal(queries.at(-1).sk, entry(1).sk);
  assert.equal(calls, 11);
  const empty = fixture([]);
  await empty.tick(run);
  await empty.tick(run);
  assert.equal(empty.queries.length, 1);
  await assert.rejects(handler({ action: 'nightly-consolidation', profileId: uid(1) }), /Invalid job/);
});

test('worker, schedule and invocation permission are optional, with no HTTP, S3 or table scan access', () => {
  const { Parameters, Resources, Conditions } = parse(readFileSync(new URL('../infra/serverless-stack.yaml', import.meta.url), 'utf8'),
    { logLevel: 'silent' });
  assert.equal(Parameters.NightlyConsolidation.Default, 'false');
  assert.equal(Parameters.ConsolidationModelId.Default, 'amazon.nova-lite-v1:0');
  assert.equal(Parameters.ProfileModelId.Default, '');
  const modelId = new RegExp('^' + Parameters.ProfileModelId.AllowedPattern + '$', 'u');
  assert.ok(modelId.test('mistral.mistral-large-3-675b-instruct'));
  assert.ok(modelId.test('us.amazon.ergo-1.0'));
  assert.deepEqual(Conditions.UseErgo, ['ProfileModelId', 'us.amazon.ergo-1.0']);
  assert.ok(!modelId.test('model*') && !modelId.test('other/region'));
  for (const name of ['Workspace', 'ConsolidationWorker']) {
    const vars = Resources[name].Properties.Environment.Variables;
    assert.equal(vars.MEMORY_PROFILE_MODEL, 'ProfileModelId');
    assert.equal(vars.MEMORY_CONSOLIDATION_MODEL, 'ConsolidationModelId');
  }
  for (const name of ['RuntimeAccess', 'ConsolidationAccess']) {
    const policy = Resources[name].Properties.PolicyDocument;
    const invoke = policy.Statement.find(statement => statement.Action === 'bedrock:InvokeModel');
    const profile = 'arn:${AWS::Partition}:bedrock:${AWS::Region}:${AWS::AccountId}:inference-profile/us.amazon.ergo-1.0';
    assert.deepEqual(invoke.Resource.at(-1), ['HasProfileModel', ['UseErgo', profile,
      'arn:${AWS::Partition}:bedrock:${AWS::Region}::foundation-model/${ProfileModelId}'], 'AWS::NoValue']);
    const regions = ['us-east-1', 'us-east-2', 'us-west-1', 'us-west-2'];
    assert.deepEqual(policy.Statement.find(item => item[0] === 'UseErgo'), ['UseErgo', {
      Effect: 'Allow', Action: 'bedrock:InvokeModel',
      Resource: regions.map(region => 'arn:${AWS::Partition}:bedrock:' + region + '::foundation-model/amazon.ergo-1.0'),
      Condition: { StringEquals: { 'bedrock:InferenceProfileArn': profile } },
    }, 'AWS::NoValue']);
  }
  for (const name of ['ConsolidationWorker', 'ConsolidationSchedule', 'ConsolidationRole', 'ConsolidationAccess', 'InvokeConsolidation']) {
    assert.equal(Resources[name].Condition, 'ScheduleConsolidation');
  }
  assert.equal(Resources.InvokeConsolidation.Properties.Principal, 'events.amazonaws.com');
  assert.equal(Resources.ConsolidationSchedule.Properties.EventBusName, undefined);
  assert.equal(Resources.InvokeConsolidation.Properties.SourceArn,
    'arn:${AWS::Partition}:events:${AWS::Region}:${AWS::AccountId}:rule/${ConsolidationSchedule}');
  assert.equal(Resources.ConsolidationWorker.Properties.Code.S3Key, 'ReleaseKey');
  assert.deepEqual(JSON.parse(Resources.ConsolidationSchedule.Properties.Targets[0].Input), { action: 'nightly-consolidation' });
  assert.doesNotMatch(JSON.stringify(Resources.ConsolidationAccess), /s3:|dynamodb:Scan|cognito-idp:|bedrock:\*/iu);
});
