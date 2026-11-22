const [mode, account, instance, bucket, project, digest, ...extra] = process.argv.slice(2);
if (extra.length || !['host', 'boundary', 'operator'].includes(mode) || !/^\d{12}$/.test(account ?? '')
    || !/^i-[a-f0-9]{17}$/.test(instance ?? '') || !/^phm-prototype-artifact-[a-z0-9-]+$/.test(bucket ?? '')
    || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(project ?? '') || !/^[a-f0-9]{64}$/.test(digest ?? '')) {
  console.error('Usage: node infra/iam/in-place-policy.mjs <host|boundary|operator> <account> <instance> <artifact-bucket> <project-id> <sha256>');
  process.exit(1);
}

const region = 'us-east-1';
const role = `arn:aws:iam::${account}:role/phm/phm-prototype-host`;
const host = `arn:aws:ec2:${region}:${account}:instance/${instance}`;
const object = `arn:aws:s3:::${bucket}/host/apps/${project}/${digest}.tar.gz`;
const source = { 'ec2:SourceInstanceARN': host };
const regional = { 'aws:RequestedRegion': region };
const nodeStatements = [
  { Effect: 'Allow', Action: 'ssm:UpdateInstanceInformation', Resource: host, Condition: { ArnEquals: source } },
  {
    Effect: 'Allow', Action: ['ssmmessages:CreateControlChannel', 'ssmmessages:OpenControlChannel'], Resource: '*',
    Condition: { ArnEquals: source, StringEquals: regional },
  },
  {
    Effect: 'Allow', Action: 's3:GetObject', Resource: object,
    Condition: { ArnEquals: source, StringEquals: { 'aws:ResourceAccount': account } },
  },
];
const statements = {
  host: nodeStatements,
  boundary: nodeStatements.slice(0, 2).map((statement) => ({
    ...statement, Condition: { ...statement.Condition, ArnEquals: { ...source, 'aws:PrincipalArn': role } },
  })),
  operator: [{
    Effect: 'Allow', Action: 'ssm:SendCommand', Resource: [
      host, `arn:aws:ssm:${region}:${account}:document/phm-install-${project}`,
    ],
  }],
};
console.log(JSON.stringify({ Version: '2012-10-17', Statement: statements[mode] }, null, 2));
