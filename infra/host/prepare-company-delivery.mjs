import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { loadProjects } from '../../src/config.ts';

const [account, bucket, ip, archive, image, ...extra] = process.argv.slice(2);
if (extra.length || !/^\d{12}$/.test(account ?? '') || !/^phm-prototype-artifact-[a-z0-9-]+$/.test(bucket ?? '')
    || !isIPv4(ip ?? '') || ip === '0.0.0.0' || !archive || !/^sha256:[a-f0-9]{64}$/.test(image ?? '')) {
  console.error('Usage: node infra/host/prepare-company-delivery.mjs <account> <artifact-bucket> <private-ip> <tar.gz> <image-id>');
  process.exit(1);
}

const company = (await loadProjects()).find(({ id }) => id === 'company-website');
if (company?.services.length !== 1) throw new Error('Expected the reviewed company website registry entry.');

const hash = createHash('sha256');
for await (const chunk of createReadStream(archive)) hash.update(chunk);
const digest = hash.digest('hex');
const proxy = await readFile(new URL('./company-website-proxy.mjs', import.meta.url));
const values = {
  ARTIFACT_BUCKET: bucket,
  ARTIFACT_KEY: `host/apps/company-website/${digest}.tar.gz`,
  ARTIFACT_SHA256: digest,
  IMAGE_ID: image,
  OWNER_ACCOUNT: account,
  HOST_ADDRESS: ip,
  PROXY_CONTENT: proxy.toString('base64'),
  SOURCE_REVISION: company.services[0].repository.commit,
};
const template = await readFile(new URL('./install-company-website.sh', import.meta.url), 'utf8');
const script = template.replace(
  /ARTIFACT_BUCKET|ARTIFACT_KEY|ARTIFACT_SHA256|IMAGE_ID|OWNER_ACCOUNT|HOST_ADDRESS|PROXY_CONTENT|SOURCE_REVISION/g,
  (marker) => values[marker],
);
const document = {
  schemaVersion: '2.2',
  description: 'Install the pinned PHM company image on the existing fixture host or restore the fixture',
  parameters: { Mode: { type: 'String', default: 'Install', allowedValues: ['Install', 'Rollback'] } },
  mainSteps: [{
    action: 'aws:runShellScript',
    name: 'applyReviewedArtifact',
    inputs: { timeoutSeconds: '120', runCommand: script.trimEnd().split('\n') },
  }],
};
console.log(JSON.stringify(document));
