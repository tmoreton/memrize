import serverlessExpress from '@codegenie/serverless-express';
import { createApp } from './http.js';

function forwardWorkspace(hosted) {
  const [requestListener] = createApp(null, { hosted }).listeners('request');
  const forward = serverlessExpress({
    app: { handler: requestListener },
    eventSourceName: 'AWS_API_GATEWAY_V2',
    respondWithErrors: false,
    binarySettings: { contentTypes: ['application/zip', 'image/png', 'image/vnd.microsoft.icon'] },
  });
  const host = new URL(hosted.origin).host;

  return (event, context) => forward({
    ...event,
    headers: { ...event.headers, host, 'x-forwarded-proto': 'https', 'x-memory-source-ip': event.requestContext.http?.sourceIp || 'unknown' },
  }, context);
}

export function createGatewayHandler({ hosted, apiId, apiDomain, publicWorkspace }) {
  if (!apiId || !apiDomain) throw new Error('Memory Workspace requires its API Gateway ID and HTTPS domain.');
  const hosts = new Map([[apiDomain, forwardWorkspace(hosted)]]);
  const publicHost = publicWorkspace && new URL(publicWorkspace.origin).host;
  if (publicHost) hosts.set(publicHost, forwardWorkspace(publicWorkspace));

  return async (event, context) => {
    const domain = event.requestContext?.domainName;
    const www = publicHost && domain === 'www.' + publicHost;
    // Trust the API Gateway context. Ignore client-supplied proxy headers.
    if (event.version !== '2.0' || event.requestContext?.apiId !== apiId
        || (!hosts.has(domain) && !www) || event.requestContext?.stage !== '$default') {
      return {
        statusCode: 403,
        headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Use the workspace HTTPS address.' }),
      };
    }
    if (www) {
      const path = event.rawPath || '/';
      const query = event.rawQueryString ? '?' + event.rawQueryString : '';
      return { statusCode: 308, headers: { location: publicWorkspace.origin + path + query, 'cache-control': 'no-store' }, body: '' };
    }
    return hosts.get(domain)(event, context);
  };
}
