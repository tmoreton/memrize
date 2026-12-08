import serverlessExpress from '@codegenie/serverless-express';
import { createApp } from './http.js';

export function createGatewayHandler({ hosted, apiId, apiDomain }) {
  if (!apiId || !apiDomain) throw new Error('Memory Workspace requires its API Gateway ID and HTTPS domain.');
  const [requestListener] = createApp(null, { hosted }).listeners('request');
  const forward = serverlessExpress({
    app: { handler: requestListener },
    eventSourceName: 'AWS_API_GATEWAY_V2',
    respondWithErrors: false,
    binarySettings: { contentTypes: ['application/zip'] },
  });
  const host = new URL(hosted.origin).host;

  return async (event, context) => {
    // Trust the API Gateway context. Ignore client-supplied proxy headers.
    if (event.version !== '2.0' || event.requestContext?.apiId !== apiId
        || event.requestContext?.domainName !== apiDomain || event.requestContext?.stage !== '$default') {
      return {
        statusCode: 403,
        headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Use the workspace HTTPS address.' }),
      };
    }
    return forward({
      ...event,
      headers: { ...event.headers, host, 'x-forwarded-proto': 'https', 'x-memory-source-ip': event.requestContext.http?.sourceIp || 'unknown' },
    }, context);
  };
}
