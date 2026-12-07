import { createGatewayHandler } from './gateway.js';
import { createHostedWorkspace } from './hosted-workspace.js';

export const handler = createGatewayHandler({
  hosted: createHostedWorkspace(),
  apiId: process.env.MEMORY_GATEWAY_ID,
  apiDomain: process.env.MEMORY_GATEWAY_DOMAIN,
});
