import { readContract } from '../../src/catalog.ts';
import { loadProjects } from '../../src/config.ts';

try {
  const [id, account, region, mode, ...extra] = process.argv.slice(2);
  if (extra.length || !/^\d{12}$/.test(account ?? '') || !/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region ?? '')
      || /^(?:cn-|us-gov-|us-iso)/.test(region) || !['read', 'write'].includes(mode)) {
    throw new Error('Usage: node infra/iam/application-policy.mjs <id> <account-id> <commercial-region> <read|write>');
  }
  const contract = await readContract(id).catch(error => {
    if (error.message !== 'Application contract not found: ' + id) throw error;
  });
  const legacy = contract?.contract.release?.production ? undefined
    : (await loadProjects().catch(error => {
      if (error.code === 'ENOENT' && contract && !process.env.PHM_PROJECTS_DIR) return [];
      throw error;
    })).find(project => project.id === id);
  const secrets = legacy?.localApplication?.secrets ?? contract?.contract.environment.secrets;
  if (!secrets?.length) throw new Error('Select a registered application with declared secrets.');
  const action = mode === 'read' ? 'ssm:GetParameter' : 'ssm:PutParameter';
  const resources = secrets.map(({ parameter }) => `arn:aws:ssm:${region}:${account}:parameter${parameter}`);
  const document = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: action, Resource: resources }] };
  if (JSON.stringify(document).length > 6144) throw new Error('The application policy exceeds the IAM managed policy size limit.');
  console.log(JSON.stringify(document, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Application policy rendering failed.');
  process.exitCode = 1;
}
