import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { AdminCreateUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { emailLinks } from './email-links.js';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { S3Client } from '@aws-sdk/client-s3';
import { CloudSkills } from './skills.js';
import { AgentCoreStore } from './agentcore-store.js';
import { AgentCoreRecords } from './agentcore-records.js';
import { DynamoStore } from './dynamo-store.js';
import { hostedAuthentication } from './hosted-auth.js';

export function createHostedWorkspace(origin = process.env.MEMORY_PUBLIC_ORIGIN) {
  const { AWS_REGION: region, MEMORY_TABLE: table,
    MEMORY_COGNITO_DOMAIN: domain, MEMORY_COGNITO_CLIENT: clientId, MEMORY_COGNITO_POOL: userPoolId,
    MEMORY_COGNITO_DESKTOP_CLIENT: desktopClientId, MEMORY_COGNITO_MCP_CLIENT: remoteClientId } = process.env;
  if (!region || !table || !clientId || !userPoolId || !origin?.startsWith('https://')
      || new URL(origin).origin !== origin
      || !/^https:\/\/[a-z0-9-]+\.auth\.[a-z0-9-]+\.amazoncognito\.com$/u.test(domain)) {
    throw new Error('Memory Workspace requires its HTTPS origin, Cognito pool, and storage configuration.');
  }

  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const memoryId = process.env.MEMRIZE_AGENTCORE_MEMORY_ID;
  const records = memoryId && new AgentCoreRecords(new BedrockAgentCoreClient({ region }), memoryId);
  const skills = process.env.MEMRIZE_FILES_BUCKET && new CloudSkills(new S3Client({ region }), process.env.MEMRIZE_FILES_BUCKET);
  const cognito = new CognitoIdentityProviderClient({ region });
  const publicSignup = process.env.MEMORY_PUBLIC_SIGNUP === 'true';
  const linkTable = process.env.MEMORY_EMAIL_LINK_TABLE;
  const auth = hostedAuthentication({ origin, domain, clientId, userPoolId, desktopClientId, remoteClientId });
  return {
    ...auth,
    publicSignup,
    emailLinks: linkTable && emailLinks({ db: client, table: linkTable, cognito, userPoolId, clientId, publicSignup, sessionCookieFor: auth.sessionCookieFor }),
    store(userId) {
      const store = records ? new AgentCoreStore(client, table, userId, records) : new DynamoStore(client, table, userId);
      store.skills = skills;
      return store;
    },
    async invite(address) {
      try {
        // Cognito handles delivery according to the pool’s invitation settings.
        await cognito.send(new AdminCreateUserCommand({
          UserPoolId: userPoolId, Username: address, DesiredDeliveryMediums: ['EMAIL'],
          UserAttributes: [{ Name: 'email', Value: address }, { Name: 'email_verified', Value: 'true' }],
        }));
        return true;
      } catch (error) {
        if (error.name === 'UsernameExistsException') return false;
        throw error;
      }
    },
  };
}
