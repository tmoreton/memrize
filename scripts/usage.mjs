// Generate a CloudWatch Logs Insights QL query. This script never connects
// to AWS or exports log events. See docs/usage.md for assumptions and units.
if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--by-operation')) {
  console.error('Usage: node scripts/usage.mjs [--by-operation]');
  process.exitCode = 1;
} else {
  const group = process.argv[2] ? ', message.operation' : '';
  const counts = ['rru', 'wru', 'searches', 'vectorSearchBytes', 'vectorWriteBytes',
    'embeddings', 'tokens', 's3Put', 's3Get', 's3List', 's3WriteBytes', 's3ReadBytes'];
  const keys = 'message.month, message.account' + group;
  console.log(`filter message.event = "memrize_usage_v1"
| stats count(*) as requests,
    sum(message.ms) as elapsedMs,
    sum(greatest(1, ceil(message.inBytes / 524288))) as httpUnits,
    sum(message.inBytes) as receivedBytes,
    sum(message.outBytes) as sentBytes,
    ${counts.map(k => 'sum(coalesce(message.' + k + ', 0)) as ' + k).join(',\n    ')}
  by ${keys}
| fields rru / requests as readsPerRequest,
    (rru * 0.125 + wru * 0.625 + tokens * 0.02 + s3Get * 0.4 +
     (s3Put + s3List) * 5 + httpUnits + requests * 0.2) / 1000000 +
    (vectorSearchBytes * 0.002 + vectorWriteBytes * 0.52) / 1073741824 +
    elapsedMs * 0.5 * 0.0000133334 / 1000 as estimatedUSD
| display ${keys}, estimatedUSD, requests, readsPerRequest, elapsedMs, receivedBytes, sentBytes,
    ${counts.join(', ')}
| sort estimatedUSD desc
| limit 10000`);
}
