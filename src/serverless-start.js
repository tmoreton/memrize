import { createGatewayHandler } from './gateway.js';
import { createHostedWorkspace } from './hosted-workspace.js';

export const handler = createGatewayHandler({
  hosted: createHostedWorkspace(),
  publicWorkspace: process.env.MEMORY_REGIONAL_DOMAIN ? createHostedWorkspace('https://' + process.env.MEMORY_REGIONAL_DOMAIN) : null,
  regionalEdgeToken: process.env.MEMORY_REGIONAL_EDGE_TOKEN,
  apiId: process.env.MEMORY_GATEWAY_ID,
  apiDomain: process.env.MEMORY_GATEWAY_DOMAIN,
});
