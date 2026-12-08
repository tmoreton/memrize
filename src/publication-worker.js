import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { AgentCoreRecords } from './agentcore-records.js';
import { publishBatch } from './publish-memory.js';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const records = new AgentCoreRecords(new BedrockAgentCoreClient({}), process.env.MEMRIZE_AGENTCORE_MEMORY_ID);
export const handler = event => publishBatch(event, db, process.env.MEMORY_TABLE, records);
