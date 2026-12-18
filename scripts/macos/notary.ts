import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const submissions = 'https://appstoreconnect.apple.com/notary/v2/submissions';
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

interface Submission {
  id: string;
  attributes: Record<string, string>;
}

function token(): string {
  const {
    APPLE_API_KEY: kid,
    APPLE_API_ISSUER: iss,
    APPLE_API_PRIVATE_KEY: key,
  } = process.env;
  if (!kid || !/^[A-Z0-9]{10}$/.test(kid) || !iss || !uuid.test(iss) || !key)
    throw new Error('Invalid App Store Connect configuration');
  const iat = Math.floor(Date.now() / 1000);
  const payload = [
    { alg: 'ES256', kid, typ: 'JWT' },
    { iss, iat, exp: iat + 600, aud: 'appstoreconnect-v1' },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
    .join('.');
  const signature = sign('sha256', Buffer.from(payload), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  return `${payload}.${signature.toString('base64url')}`;
}

async function request(id: string, body?: string): Promise<Submission> {
  const response = await fetch(submissions + (id ? `/${id}` : ''), {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${token()}`,
      'Content-Type': 'application/json',
    },
    body,
  });
  if (!response.ok) {
    console.error(`Notary API HTTP ${response.status}`);
    throw new Error(`Notary API HTTP ${response.status}`);
  }
  const { data } = (await response.json()) as { data: Submission };
  if (
    !data ||
    typeof data.id !== 'string' ||
    !uuid.test(data.id) ||
    (id && data.id.toLowerCase() !== id.toLowerCase()) ||
    !data.attributes
  )
    throw new Error('Invalid notarization receipt');
  return data;
}

// The upload credentials are scoped to this submission. Never put them in argv
// or make them available to any subsequent build, signing or verification step.
function upload(file: string, attributes: Submission['attributes']): void {
  const {
    awsAccessKeyId,
    awsSecretAccessKey,
    awsSessionToken,
    bucket,
    object,
  } = attributes;
  if (
    ![
      awsAccessKeyId,
      awsSecretAccessKey,
      awsSessionToken,
      bucket,
      object,
    ].every((value) => typeof value === 'string' && value.length > 0) ||
    !/^[a-z0-9][a-z0-9.-]+$/.test(bucket!) ||
    object!.startsWith('-')
  )
    throw new Error('Invalid notary upload destination');
  const result = spawnSync(
    'aws',
    [
      's3api',
      'put-object',
      '--bucket',
      bucket!,
      '--key',
      object!,
      '--body',
      file,
    ],
    {
      env: {
        PATH: process.env.PATH,
        AWS_ACCESS_KEY_ID: awsAccessKeyId,
        AWS_SECRET_ACCESS_KEY: awsSecretAccessKey,
        AWS_SESSION_TOKEN: awsSessionToken,
        AWS_DEFAULT_REGION: 'us-west-2',
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_CONFIG_FILE: '/dev/null',
        AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      },
      timeout: 300_000,
      stdio: 'ignore',
    },
  );
  if (result.status !== 0) {
    console.error('Notary upload failed');
    throw new Error('Notary upload failed');
  }
}

async function notarize(file: string): Promise<string> {
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  const { id, attributes } = await request(
    '',
    JSON.stringify({
      submissionName: basename(file),
      sha256,
    }),
  );
  console.log(`Notary submission: ${id}`);
  upload(file, attributes);
  const deadline = Date.now() + 20 * 60_000;
  while (Date.now() < deadline) {
    await sleep(15_000);
    const {
      attributes: { status },
    } = await request(id);
    if (status === 'Accepted') return id;
    if (status !== 'In Progress') throw new Error('Notarization not accepted');
  }
  throw new Error('Notarization timed out');
}

export default notarize;
