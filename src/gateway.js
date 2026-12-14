import { measureRequest } from './usage.js';
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import serverlessExpress from '@codegenie/serverless-express';
import { createApp } from './http.js';

function edgeViewerIp(headers, token) {
  // The regional API remains reachable during cutover and for rollback. Only our
  // distribution sets the origin token and supplies the viewer's IP and port.
  if (!token || !headers['x-memrize-edge']) return;
  const supplied = Buffer.from(headers['x-memrize-edge']);
  if (supplied.length !== token.length || !timingSafeEqual(supplied, token)) return;
  const address = headers['cloudfront-viewer-address'] ?? '';
  const split = address.lastIndexOf(':');
  const port = address.slice(split + 1);
  if (split < 1 || !/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535) return;
  const ip = address.slice(0, split);
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  if (isIP(bare) && !bare.includes('%')) return bare;
}

function forwardWorkspace(hosted, edgeToken) {
  const [requestListener] = createApp(null, { hosted }).listeners('request');
  const forward = serverlessExpress({
    app: { handler: requestListener },
    eventSourceName: 'AWS_API_GATEWAY_V2',
    respondWithErrors: false,
    binarySettings: { contentTypes: ['application/zip', 'application/octet-stream', 'image/png', 'image/jpeg', 'image/vnd.microsoft.icon', 'video/mp4'] },
  });
  const host = new URL(hosted.origin).host;

  const token = edgeToken && Buffer.from(edgeToken);
  return (event, context) => {
    const headers = { ...event.headers, host, 'x-forwarded-proto': 'https' };
    const viewer = edgeViewerIp(headers, token);
    delete headers['x-memrize-edge'];
    delete headers['cloudfront-viewer-address'];
    headers['x-memory-source-ip'] = viewer || event.requestContext.http?.sourceIp || 'unknown';
    if (token && event.rawPath === '/health') {
      console.info(JSON.stringify({ event: 'regional_health', verifiedViewer: Boolean(viewer) }));
    }
    return forward({ ...event, headers }, context);
  };
}

export function createGatewayHandler({ hosted, apiId, apiDomain, publicWorkspace, regionalEdgeToken }) {
  if (!apiId || !apiDomain) throw new Error('Memory Workspace requires its API Gateway ID and HTTPS domain.');
  const hosts = new Map([[apiDomain, forwardWorkspace(hosted)]]);
  const publicHost = publicWorkspace && new URL(publicWorkspace.origin).host;
  if (publicHost) hosts.set(publicHost, forwardWorkspace(publicWorkspace, regionalEdgeToken));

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
    return measureRequest(event, () => hosts.get(domain)(event, context));
  };
}
