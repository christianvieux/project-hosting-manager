const [account, bucket, ...extra] = process.argv.slice(2);
if (extra.length || !/^\d{12}$/.test(account ?? '') || !/^phm-prototype-artifact-[a-z0-9-]+$/.test(bucket ?? '')) {
  throw new Error('Usage: managed-publisher.mjs <account-id> <existing-artifact-bucket>');
}
const objects = [`arn:aws:s3:::${bucket}/contracts/*.json`, `arn:aws:s3:::${bucket}/host/apps/*/*.tar.gz`];
const owner = { 'aws:ResourceAccount': account };
console.log(JSON.stringify({ Version: '2012-10-17', Statement: [
  { Effect: 'Allow', Action: 's3:GetObject', Resource: objects, Condition: { StringEquals: owner } },
  {
    Effect: 'Allow', Action: 's3:PutObject', Resource: objects,
    Condition: { StringEquals: { ...owner, 's3:if-none-match': '*', 's3:x-amz-server-side-encryption': 'AES256' } },
  },
  {
    Effect: 'Allow', Action: ['dynamodb:GetItem', 'dynamodb:PutItem'],
    Resource: `arn:aws:dynamodb:us-east-1:${account}:table/phm-prototype-lease`,
    Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['catalog'] } },
  },
] }, null, 2));
