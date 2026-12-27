// Verify an S3-compatible bucket for Hydromart uploads and set who may read it.
// Primary target: BiznetGio NEO (Ceph RGW). Also works for Cloudflare R2 / MinIO.
//
// Usage (fill your real access key + secret — do NOT commit them):
//   STORAGE_S3_ENDPOINT=https://nos.jkt-1.neo.id \
//   STORAGE_S3_REGION=jkt-1 \
//   STORAGE_S3_BUCKET=hydromart-products \
//   STORAGE_S3_ACCESS_KEY_ID=xxxx \
//   STORAGE_S3_SECRET_ACCESS_KEY=xxxx \
//   STORAGE_PUBLIC_BASE_URL=https://nos.jkt-1.neo.id/hydromart-products \
//   node scripts/verify-object-storage.mjs
//
// It: opens PUBLIC_PREFIXES to anonymous reads and nothing else, forces the bucket ACL back to
// `private`, sets a UU PDP lifecycle rule (expire pod/* after POD_RETENTION_DAYS, default 365),
// then proves it with one probe file per folder: a public one is served to a stranger, a
// personal one (PERSONAL_PREFIXES) is refused to a stranger and still read with credentials.
// Last, it PROVES that an anonymous client cannot LIST the bucket. Exit 0 = storage is ready.
//
// STORAGE_READER_ACCESS_KEY_ID / STORAGE_READER_SECRET_ACCESS_KEY: the key the services sign links
// to the personal folders with, when it is not the bucket's own. While everything was public a key
// without read rights went unnoticed; behind the closed folders its links would answer 403.
//
// STORAGE_PRIVATE=1 is the mode for a bucket that must NOT serve anonymous reads (PRIVATE_BUCKETS
// below: hydromart-pod, read through presigned links since 27 Nov 2026). It deletes the bucket
// policy instead of setting one, reads the probe back with credentials, and PROVES an anonymous GET
// of it answers 401/403. Public mode on a PRIVATE_BUCKETS name is refused.
//
// Why the ACL and the listing proof: measured 2026-08-17 against production, unauthenticated,
//
//   GET https://nos.jkt-1.neo.id/hydromart-pod?list-type=2      -> 200   (every PoD photo)
//   GET https://nos.jkt-1.neo.id/hydromart-products?list-type=2 -> 200   (every avatar)
//   GET https://nos.jkt-1.neo.id/hydromart-facer?list-type=2    -> 403   (correct)
//
// The policy below was never the problem — it grants `s3:GetObject` and nothing else. What
// enables listing on Ceph RGW is a bucket ACL granting READ to AllUsers, which a canned
// `public-read` sets and which no policy edit removes. Serving a catalog image to whoever holds
// its URL is the intent; handing over the index of every proof-of-delivery photo is not.

import { randomUUID } from 'node:crypto';
import {
  S3Client,
  PutObjectCommand,
  PutBucketAclCommand,
  PutBucketPolicyCommand,
  DeleteBucketPolicyCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

import { EVIDENCE_PREFIXES, applyRules, evidenceRules } from './lib/s3-lifecycle.mjs';

const env = (k) => {
  const v = process.env[k];
  if (!v) {
    console.error(`missing env ${k}`);
    process.exit(2);
  }
  return v;
};

const endpoint = env('STORAGE_S3_ENDPOINT');
const region = process.env.STORAGE_S3_REGION || 'us-east-1';
const bucket = env('STORAGE_S3_BUCKET');
const publicBase = env('STORAGE_PUBLIC_BASE_URL').replace(/\/+$/, '');
// UU PDP retention: expire pod/* files on the same window the DB purge uses.
const retentionDays = Number(process.env.POD_RETENTION_DAYS || 365);

const client = new S3Client({
  region,
  endpoint,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env('STORAGE_S3_ACCESS_KEY_ID'),
    secretAccessKey: env('STORAGE_S3_SECRET_ACCESS_KEY'),
  },
});

// Buckets that are never anonymously readable: only the private mode may run on them.
const PRIVATE_BUCKETS = ['hydromart-pod', 'hydromart-visits', 'hydromart-facer'];
const privateMode = process.env.STORAGE_PRIVATE === '1';
// F-32: public mode makes a bucket anonymously readable. The employee face photos live in a bucket
// that must stay private; private mode (policy deleted, anonymous GET proven refused) is what it needs.
if (!privateMode && /face/i.test(bucket)) {
  console.error(`refusing: bucket "${bucket}" looks like the face-photo bucket, which must never be public.`);
  process.exit(1);
}
if (!privateMode && PRIVATE_BUCKETS.includes(bucket)) {
  console.error(
    `refusing: bucket "${bucket}" is private (presigned links only); run with STORAGE_PRIVATE=1, never public-read.`,
  );
  process.exit(1);
}

// F-001: hydromart-products also holds profile photos, agen registration photos (often a KTP) and
// transfer receipts. This is the list of what a stranger may open; a folder that is not on it is
// closed, a new one included. PERSONAL_PREFIXES only names the ones worth proving closed.
const PUBLIC_PREFIXES = ['products', 'promotions', 'qris'];
const PERSONAL_PREFIXES = ['avatars', 'resellers', 'payment-proof'];

const publicReadPolicy = {
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: ['*'] },
      Action: ['s3:GetObject'],
      Resource: PUBLIC_PREFIXES.map((prefix) => `arn:aws:s3:::${bucket}/${prefix}/*`),
    },
  ],
};

const readerKey = process.env.STORAGE_READER_ACCESS_KEY_ID;
const reader = readerKey
  ? new S3Client({
      region,
      endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: readerKey,
        secretAccessKey: env('STORAGE_READER_SECRET_ACCESS_KEY'),
      },
    })
  : client;

/**
 * One probe object under `prefix`, read back as a stranger and, for a closed folder, with the
 * services' credentials. Only 401/403 prove "closed": 404, a 5xx or a network error prove nothing.
 * Returns whether it held; the probe is deleted either way, and a refused delete only warns.
 */
async function prove(prefix, open) {
  const key = `${prefix}/${randomUUID()}.txt`;
  const url = `${publicBase}/${key}`;
  const body = Buffer.from(`hydromart-storage-probe ${key}`);
  const fail = (why) => {
    console.error(`✗ ${why}`);
    return false;
  };
  await client.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'text/plain' }),
  );
  try {
    const anon = await fetch(url);
    const got = Buffer.from(await anon.arrayBuffer());
    if (open) {
      if (anon.status !== 200) {
        return fail(
          `public GET ${url} -> ${anon.status} (folder not public, or STORAGE_PUBLIC_BASE_URL wrong)`,
        );
      }
      if (!got.equals(body)) return fail(`public GET ${url} -> 200 but bytes differ`);
      console.log(`✓ public GET ${url} -> 200, bytes match`);
      return true;
    }
    if (anon.status === 200) {
      return fail(`anonymous GET ${url} -> 200 — the folder is still publicly readable.`);
    }
    if (anon.status !== 401 && anon.status !== 403) {
      return fail(`anonymous GET ${url} -> ${anon.status}: private NOT proven (expected 401/403).`);
    }
    console.log(`✓ anonymous GET ${url} -> ${anon.status}, objects need a signed link`);
    try {
      const back = await reader.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!Buffer.from(await back.Body.transformToByteArray()).equals(body)) {
        return fail(`credentialed GET ${bucket}/${key} -> bytes differ`);
      }
    } catch (e) {
      return fail(
        `credentialed GET ${bucket}/${key} -> ${e.name}: links signed by the services will not open`,
      );
    }
    console.log(`✓ credentialed GET ${bucket}/${key} -> bytes match`);
    return true;
  } finally {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      console.log(`✓ probe object ${bucket}/${key} deleted`);
    } catch (e) {
      console.warn(`! could not delete probe object ${bucket}/${key} (${e.name}); remove it by hand`);
    }
  }
}

async function main() {
  if (privateMode) {
    // 1) No bucket policy at all. "No policy" is already the goal, so a bucket that never had one
    // (NoSuchBucketPolicy / 404) is success; the anonymous GET proof below decides the rest.
    try {
      await client.send(new DeleteBucketPolicyCommand({ Bucket: bucket }));
      console.log('✓ bucket policy deleted (private bucket: no anonymous grant)');
    } catch (e) {
      if (e.name === 'NoSuchBucketPolicy' || e.$metadata?.httpStatusCode === 404) {
        console.log('✓ bucket has no policy');
      } else {
        console.warn(`! could not delete bucket policy (${e.name}); the anonymous GET proof decides`);
      }
    }
  } else {
    // 1) Open the public folders, and only those (R2: skip — set public via dashboard).
    try {
      await client.send(
        new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify(publicReadPolicy) }),
      );
      console.log(`✓ bucket policy set: public read on ${PUBLIC_PREFIXES.join('/, ')}/ only`);
    } catch (e) {
      console.warn(
        `! could not set bucket policy (${e.name}); set public access in the console instead — the proofs below decide`,
      );
    }
  }

  // 1b) …and take the LISTING back. The policy above grants `s3:GetObject` only; a bucket
  // ACL granting READ to AllUsers is a separate grant that no policy edit touches, and it
  // is what makes the whole index anonymously readable.
  try {
    await client.send(new PutBucketAclCommand({ Bucket: bucket, ACL: 'private' }));
    console.log(
      privateMode
        ? '✓ bucket ACL forced to private'
        : '✓ bucket ACL forced to private (public folders stay readable via the policy)',
    );
  } catch (e) {
    console.warn(`! could not set bucket ACL (${e.name}); set it to private in the console`);
  }

  // 1b) UU PDP retention: expire the evidence prefixes (pod/, payment-proof/) after the window.
  //     Prefix-filtered, so harmless in a bucket that holds neither. MERGED into the bucket's
  //     existing rules — this used to Put a single pod/ rule, replacing everything else — and
  //     old versions expire too, because with versioning on a plain expiry only adds a delete
  //     marker and the bytes stay behind.
  try {
    const rules = evidenceRules({
      prefixes: EVIDENCE_PREFIXES,
      days: retentionDays,
      idPrefix: 'expire-evidence',
    });
    const outcome = await applyRules(client, bucket, rules, { retire: ['expire-pod-uu-pdp'] });
    console.log(
      `✓ lifecycle rules ${outcome}: expire ${EVIDENCE_PREFIXES.join(', ')} after ${retentionDays}d`,
    );
  } catch (e) {
    console.warn(
      `! could not set lifecycle rules (${e.name}); set ${EVIDENCE_PREFIXES.join(', ')} expiry ${retentionDays}d in the console`,
    );
  }

  // 2) One probe per folder. "The bucket is public" and "the folder this adapter writes to is
  // public" are not the same claim once a bucket is shared, so every folder is asked by name.
  const expected = privateMode
    ? [['probe', false]]
    : [...PUBLIC_PREFIXES.map((p) => [p, true]), ...PERSONAL_PREFIXES.map((p) => [p, false])];
  let held = true;
  for (const [prefix, open] of expected) held = (await prove(prefix, open)) && held;
  if (!held) process.exit(1);
  /*
   * 3) The half that "public bucket" quietly costs you: anyone holding an object's URL may
   *    read THAT OBJECT — nobody may read the INDEX. Proved, not assumed, and exactly as a
   *    stranger would: no credentials on this request at all.
   *
   *    Exits 1. A bucket that hands out the list of every proof-of-delivery photo is not a
   *    warning to scroll past; it is the finding, and a green run must not be able to
   *    contain it.
   */
  const listRes = await fetch(`${publicBase}?list-type=2&max-keys=1`);
  if (listRes.status === 200) {
    console.error(
      `✗ anonymous LIST ${publicBase} -> 200 — the bucket index is public.\n` +
        '  The GetObject policy is not the cause; a bucket ACL granting READ to AllUsers is.\n' +
        '  This run tried to set that ACL back to private and the bucket still lists, so set\n' +
        '  it to private in the provider console and re-run.',
    );
    process.exit(1);
  }
  console.log(`✓ anonymous LIST ${publicBase} -> ${listRes.status}, the index stays private`);
  console.log('\nStorage READY. Set STORAGE_DRIVER=s3 with these values in the service env.');
}

main().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
