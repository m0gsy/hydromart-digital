#!/usr/bin/env node
/*
 * Copy the object buckets offsite. Nothing did this before — not cron, not deploy, not a gate.
 *
 * `backup-db.sh` + `backup-offsite.sh` carry the DATABASES offsite every night and read them
 * back. But seven services write FILES, and not one byte of those buckets was copied anywhere:
 *
 *   pod/            proof-of-delivery photos and signatures  (the receipt for a delivery)
 *   payment-proof/  transfer slips                            (the receipt for money)
 *   avatars/        profile photos
 *   products/       catalogue images
 *   qris/           depot payment QR codes
 *   resellers/      reseller documents
 *   uploads/        everything else
 *
 * Restoring every database onto a fresh box gives you orders that reference photographs that
 * no longer exist. For `pod/` and `payment-proof/` that is not cosmetic: those two prefixes are
 * the evidence behind a delivery and behind a payment. A dispute six months from now is settled
 * by a file, and the file was on one bucket, on one provider, with no copy.
 *
 * THERE IS NOT ONE BUCKET, AND THERE IS NOT ONE KEY PAIR. `docker-compose.prod.yml` gives auth,
 * product, delivery and hr a bucket AND credentials of their own; customer and payment fall
 * back to auth's. Reading a single `S3_BUCKET` with a single key would have copied a quarter of
 * the evidence and printed a success line — so the set below is derived from the same variables
 * compose reads, with the same fallbacks, and the ones compose marks required (`:?`) are
 * required here too.
 *
 *   STORAGE_S3_ENDPOINT [/ STORAGE_S3_REGION]
 *   {AUTH,PRODUCT,DELIVERY}_STORAGE_S3_{BUCKET,ACCESS_KEY_ID,SECRET_ACCESS_KEY}   required
 *   {CUSTOMER,PAYMENT}_STORAGE_S3_*                            optional, default to AUTH's
 *   HR_STORAGE_S3_*                                            optional
 *   BACKUP_OFFSITE_DEST=s3://<backup bucket>[/prefix]
 *   BACKUP_S3_ACCESS_KEY_ID / _SECRET_ACCESS_KEY [/ _ENDPOINT / _REGION]
 *
 *   node scripts/backup-objects.mjs [--dry-run] [--self-test]
 *   node scripts/backup-objects.mjs --restore [--dry-run]     # the other direction
 *   node scripts/backup-objects.mjs --rehearse-restore        # the same journey to a scratch
 *                                                             # prefix; never touches a live key
 *
 * THE REFUSAL THAT MATTERS: this never deletes anything at the destination. A "sync" that
 * mirrors deletions faithfully reproduces the accident you are backing up against — somebody
 * deletes a prefix, the next run deletes the copy, and the backup is a second casualty rather
 * than the recovery. Objects that vanish upstream stay here.
 *
 * The one bounded exception is the privacy policy's 12 months. `pod/` and `payment-proof/`
 * hold photographs of people and of their banking apps, and the policy promises they are
 * deleted; a backup that keeps them forever makes that sentence false. So the DESTINATION
 * carries lifecycle rules (set below, by this script, never a delete call): the copy of those
 * two prefixes expires `EVIDENCE_BACKUP_DAYS` days after it was written — the source's 365 plus a
 * month of margin — and the source buckets get the same rule at 365. Everything else, the
 * catalogue images and QR codes and avatars, still only grows.
 *
 * Incremental by (key, size). Two objects with the same key and the same byte count are taken
 * to be the same object — these are write-once uploads under a uuid-shaped key, not files that
 * get edited in place. That is a deliberate ceiling: it will not notice a same-length rewrite.
 * A checksum per object would cost a HEAD round trip each, every night, forever.
 *
 * ENCRYPTED COPIES, for a destination that must not be able to open them (the second provider, outside
 * Indonesia; scripts/backup-second-provider.sh sets this):
 *
 *   BACKUP_OBJECTS_CERT=<public .pem>    seal every file to this certificate before it leaves the box,
 *                                        with the openssl command the database dumps already use
 *   BACKUP_OBJECTS_KEY=<private .pem>    with --restore: open them again. Run that where the private key
 *                                        is, never on the server.
 *
 * They live under `objects-enc/`, named `<key>.<original size>.enc`, so a run is still incremental by
 * (key, size) from one listing and a sealed copy can never be mistaken for a plain one.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  GetBucketVersioningCommand,
  PutBucketVersioningCommand,
} from '@aws-sdk/client-s3';

import { rehearseRestore } from './lib/restore-rehearsal.mjs';
import {
  EVIDENCE_BACKUP_DAYS,
  EVIDENCE_DAYS,
  EVIDENCE_PREFIXES,
  alreadyApplied,
  applyRules,
  evidenceRules,
  mergeRules,
} from './lib/s3-lifecycle.mjs';

/*
 * Pure, so it can be tested without a bucket. Returns the objects that still have to move.
 * `dest` maps key -> size for what is ALREADY at the destination.
 */
export function plan(found, dest) {
  return found.filter((o) => {
    const have = dest.get(o.Key);
    return have === undefined || have !== o.Size;
  });
}

/* A sealed copy's name carries the size of what is inside: the sealed size says nothing about it. */
export const sealedName = (key, size) => `${key}.${size}.enc`;
export function openName(name) {
  const m = /^(.+)\.(\d+)\.enc$/.exec(name);
  return m ? { Key: m[1], Size: Number(m[2]) } : null;
}

const openssl = (args, input) => {
  const r = spawnSync('openssl', args, { input, maxBuffer: 2 ** 30 });
  // The command and its exit, never its output: that can quote the bytes it was given.
  if (r.error || r.status !== 0) {
    throw new Error(`openssl ${args.slice(0, 2).join(' ')} failed (${r.error?.code ?? r.status})`);
  }
  return r.stdout;
};

// 1.2.840.113549.1.7.3, PKCS#7 enveloped data: how a sealed file begins, and how no photograph does.
const ENVELOPED = Buffer.from('06092a864886f70d010703', 'hex');
export function seal(body, cert) {
  const out = openssl(['smime', '-encrypt', '-aes256', '-binary', '-outform', 'DER', cert], body);
  if (!out.subarray(0, 32).includes(ENVELOPED)) {
    throw new Error('openssl returned something that is not an encrypted envelope; not sending it');
  }
  return out;
}
export const unseal = (body, key) =>
  openssl(['smime', '-decrypt', '-binary', '-inform', 'DER', '-inkey', key], body);

/*
 * Which buckets exist and which key opens each, from the same variables compose reads. Pure,
 * because getting this wrong is silent: it does not fail, it backs up less than you think and
 * says nothing.
 */
export function sources(env) {
  const at = (p) => ({
    bucket: env[`${p}_STORAGE_S3_BUCKET`],
    accessKeyId: env[`${p}_STORAGE_S3_ACCESS_KEY_ID`],
    secretAccessKey: env[`${p}_STORAGE_S3_SECRET_ACCESS_KEY`],
  });
  const complete = (s) => Boolean(s.bucket && s.accessKeyId && s.secretAccessKey);
  const or = (a, b) => ({
    bucket: a.bucket || b.bucket,
    accessKeyId: a.accessKeyId || b.accessKeyId,
    secretAccessKey: a.secretAccessKey || b.secretAccessKey,
  });

  const auth = at('AUTH');
  const required = { AUTH: auth, PRODUCT: at('PRODUCT'), DELIVERY: at('DELIVERY') };
  const missing = Object.entries(required)
    .filter(([, s]) => !complete(s))
    .map(([k]) => k);
  if (missing.length) {
    throw new Error(
      `incomplete ${missing.join(', ')} storage settings — compose marks these required, so a ` +
        'missing one means a bucket full of evidence would go unbacked in silence',
    );
  }

  const hr = at('HR');
  if (hr.bucket && !complete(hr)) {
    // Compose lets HR's key be empty. A bucket named with no key to read it cannot be copied,
    // and skipping it quietly is the exact failure this function exists to prevent.
    throw new Error(
      'HR_STORAGE_S3_BUCKET is set but its key pair is not — that bucket cannot be copied, and ' +
        'leaving it out without saying so is how evidence goes missing',
    );
  }

  const all = [
    auth,
    or(at('CUSTOMER'), auth),
    required.PRODUCT,
    or(at('PAYMENT'), auth),
    required.DELIVERY,
    ...(complete(hr) ? [hr] : []),
  ];
  // Customer and payment usually resolve to auth's bucket. Copying it three times would be
  // harmless and slow; deduping keeps the log honest about how many buckets there are.
  const seen = new Set();
  return all.filter((s) => !seen.has(s.bucket) && seen.add(s.bucket));
}

if (process.argv.includes('--self-test')) {
  const { strict: assert } = await import('node:assert');
  const objs = [
    { Key: 'pod/a.jpg', Size: 100 },
    { Key: 'pod/b.jpg', Size: 200 },
    { Key: 'payment-proof/c.png', Size: 300 },
  ];
  assert.deepEqual(
    plan(objs, new Map()).map((o) => o.Key),
    ['pod/a.jpg', 'pod/b.jpg', 'payment-proof/c.png'],
  );
  // A second run over an unchanged bucket must move nothing, or the nightly job re-uploads the
  // whole bucket every night and the bill grows while the safety does not.
  assert.deepEqual(plan(objs, new Map(objs.map((o) => [o.Key, o.Size]))), []);
  // Same key, different byte count = something was replaced upstream. Copy it again; the
  // destination is versioned, so the old bytes survive underneath.
  assert.deepEqual(
    plan(objs, new Map([['pod/a.jpg', 99]]))
      .map((o) => o.Key)
      .sort(),
    ['payment-proof/c.png', 'pod/a.jpg', 'pod/b.jpg'],
  );
  // An object that exists ONLY at the destination is absent from the plan, and no other code
  // path can remove it. This is the refusal, asserted.
  assert.deepEqual(plan([], new Map([['pod/gone.jpg', 1]])), []);

  // The bug review caught: one `S3_BUCKET` and one key would have copied a quarter of the
  // evidence and reported success.
  const env = (o) => {
    const e = {};
    for (const [p, b] of Object.entries(o)) {
      e[`${p}_STORAGE_S3_BUCKET`] = b;
      e[`${p}_STORAGE_S3_ACCESS_KEY_ID`] = `${b}-key`;
      e[`${p}_STORAGE_S3_SECRET_ACCESS_KEY`] = `${b}-secret`;
    }
    return e;
  };
  const four = env({ AUTH: 'a', PRODUCT: 'p', DELIVERY: 'd', HR: 'h' });
  assert.deepEqual(
    sources(four).map((s) => s.bucket),
    ['a', 'p', 'd', 'h'],
  );
  assert.equal(sources(four)[1].accessKeyId, 'p-key', 'each bucket must use its OWN key');
  // customer and payment share auth's bucket in compose: it appears once, not three times.
  assert.deepEqual(
    sources(env({ AUTH: 'a', PRODUCT: 'p', DELIVERY: 'd' })).map((s) => s.bucket),
    ['a', 'p', 'd'],
  );
  // A customer bucket of its own, opened by auth's key — the exact shape compose's `:-` writes.
  const cust = {
    ...env({ AUTH: 'a', PRODUCT: 'p', DELIVERY: 'd' }),
    CUSTOMER_STORAGE_S3_BUCKET: 'c',
  };
  assert.deepEqual(
    sources(cust).map((s) => s.bucket),
    ['a', 'c', 'p', 'd'],
  );
  assert.equal(sources(cust)[1].accessKeyId, 'a-key');
  // A required bucket missing must THROW. Quietly returning the other two is the failure mode.
  assert.throws(() => sources(env({ AUTH: 'a', PRODUCT: 'p' })), /DELIVERY/);
  // A key present but its secret missing is just as unbacked as no bucket at all.
  assert.throws(() => sources({ ...four, DELIVERY_STORAGE_S3_SECRET_ACCESS_KEY: '' }), /DELIVERY/);
  // Named but unopenable is louder than skipped.
  assert.throws(
    () =>
      sources({ ...env({ AUTH: 'a', PRODUCT: 'p', DELIVERY: 'd' }), HR_STORAGE_S3_BUCKET: 'h' }),
    /HR_STORAGE_S3_BUCKET is set but its key pair is not/,
  );

  // Lifecycle rules. PutBucketLifecycleConfiguration REPLACES the rule set, so three scripts
  // each writing their own rule deleted each other's; these are the properties that stop it.
  const keep = { ID: 'expire-noncurrent', Status: 'Enabled', Filter: { Prefix: '' } };
  const ours = evidenceRules({ prefixes: ['pod/', 'payment-proof/'], days: 365, idPrefix: 'x' });
  assert.deepEqual(
    ours.map((r) => r.ID),
    ['x-pod', 'x-payment-proof'],
  );
  assert.equal(ours[0].Expiration.Days, 365);
  assert.equal(
    ours[0].NoncurrentVersionExpiration.NoncurrentDays,
    30,
    'old versions must go too, or a versioned bucket keeps the bytes behind a delete marker',
  );
  // Somebody else's rule survives; ours are added.
  assert.deepEqual(
    mergeRules([keep], ours).map((r) => r.ID),
    ['expire-noncurrent', 'x-pod', 'x-payment-proof'],
  );
  // The same ID is replaced in place, never duplicated.
  const stale = { ...ours[0], Expiration: { Days: 999 } };
  const merged = mergeRules([stale, keep], ours);
  assert.equal(merged.filter((r) => r.ID === 'x-pod').length, 1);
  assert.equal(merged.find((r) => r.ID === 'x-pod').Expiration.Days, 365);
  // A renamed rule from an earlier version is retired, not left overlapping the new one.
  assert.deepEqual(
    mergeRules([{ ID: 'expire-pod-uu-pdp' }, keep], ours, ['expire-pod-uu-pdp']).map((r) => r.ID),
    ['expire-noncurrent', 'x-pod', 'x-payment-proof'],
  );
  // Idempotent: applying what is already there must not write again.
  assert.equal(alreadyApplied(mergeRules([keep], ours), ours), true);
  assert.equal(alreadyApplied([keep], ours), false);
  assert.equal(alreadyApplied([stale, ...ours.slice(1)], ours), false);
  assert.equal(alreadyApplied(mergeRules([{ ID: 'old' }], ours), ours, ['old']), false);
  // The copy must outlive the source by a margin, never the other way round, and the source
  // window is the one the privacy policy states.
  assert.equal(EVIDENCE_DAYS, 365);
  assert.ok(EVIDENCE_BACKUP_DAYS > EVIDENCE_DAYS);
  assert.deepEqual(EVIDENCE_PREFIXES, ['pod/', 'payment-proof/']);

  // applyRules against a stand-in bucket: what it reads, what it writes, and when it writes.
  const fakeBucket = (initial) => {
    const state = { rules: initial, puts: 0, missing: initial === null };
    return {
      state,
      send: async (command) => {
        const kind = command.constructor.name;
        if (kind === 'GetBucketLifecycleConfigurationCommand') {
          if (state.missing) {
            throw Object.assign(new Error('none'), { name: 'NoSuchLifecycleConfiguration' });
          }
          return { Rules: state.rules };
        }
        state.puts += 1;
        state.missing = false;
        state.rules = command.input.LifecycleConfiguration.Rules;
        return {};
      },
    };
  };
  const bare = fakeBucket(null);
  assert.equal(await applyRules(bare, 'b', ours), 'set (2 rule(s) in total)');
  assert.equal(bare.state.puts, 1, 'a bucket with no rules gets them');
  assert.equal(await applyRules(bare, 'b', ours), 'already set');
  assert.equal(bare.state.puts, 1, 'the second night must not write again');

  const shared = fakeBucket([keep]);
  await applyRules(shared, 'b', ours);
  assert.ok(
    shared.state.rules.some((r) => r.ID === 'expire-noncurrent'),
    'the rule s3-prune wrote must survive — it used to be wiped and re-added each night',
  );
  assert.equal(shared.state.rules.length, 3);

  const looking = fakeBucket([keep]);
  assert.equal(await applyRules(looking, 'b', ours, { dryRun: true }), 'NOT set yet (dry run)');
  assert.equal(looking.state.puts, 0, 'a dry run only reads');
  assert.equal(await applyRules(shared, 'b', ours, { dryRun: true }), 'already set');

  const refusing = {
    send: async () => {
      throw Object.assign(new Error('nope'), { name: 'AccessDenied' });
    },
  };
  await assert.rejects(() => applyRules(refusing, 'b', ours), /nope/);

  // The restore rehearsal, against an in-memory stand-in for two buckets. What matters: the
  // journey completes and cleans up, it NEVER writes or deletes a key outside its scratch
  // prefix, and each way it can go wrong is reported rather than swallowed.
  const memoryBucket = (
    objects,
    { failPut = false, failDelete = false, versioned = false } = {},
  ) => {
    const store = new Map(Object.entries(objects));
    const writes = [];
    const deletes = [];
    let version = 0;
    const body = (bytes) => ({ transformToByteArray: async () => bytes });
    return {
      store,
      writes,
      deletes,
      send: async (command) => {
        const kind = command.constructor.name;
        const { Key, Prefix, Body } = command.input;
        if (kind === 'ListObjectsV2Command') {
          return {
            Contents: [...store.keys()]
              .filter((k) => k.startsWith(Prefix || ''))
              .map((k) => ({ Key: k, Size: store.get(k).length })),
          };
        }
        if (kind === 'GetObjectCommand') {
          if (!store.has(Key)) throw Object.assign(new Error('no'), { name: 'NoSuchKey' });
          return { Body: body(store.get(Key)), ContentType: 'image/jpeg' };
        }
        if (kind === 'PutObjectCommand') {
          if (failPut) throw Object.assign(new Error('chunked'), { name: 'InvalidChunkSizeError' });
          writes.push(Key);
          store.set(Key, Buffer.from(Body));
          return versioned ? { VersionId: `v${(version += 1)}` } : {};
        }
        if (kind === 'DeleteObjectCommand') {
          if (failDelete) throw Object.assign(new Error('no'), { name: 'AccessDenied' });
          deletes.push({ Key, VersionId: command.input.VersionId });
          store.delete(Key);
          return {};
        }
        throw new Error(`unexpected ${kind}`);
      },
    };
  };
  const photo = (s) => Buffer.from(s);
  const backedUp = () =>
    memoryBucket({ 'objects/b/pod/a.jpg': photo('AAAA'), 'objects/b/pod/b.jpg': photo('BBBB') });
  const rehearse = (live, backup) =>
    rehearseRestore({
      live,
      backup,
      liveBucket: 'b',
      backupBucket: 'bk',
      prefix: 'objects/b/',
      runId: 'run1',
      limit: 5,
    });

  const liveOk = memoryBucket(
    { 'pod/a.jpg': photo('AAAA'), 'pod/b.jpg': photo('BBBB') },
    { versioned: true },
  );
  const good = await rehearse(liveOk, backedUp());
  assert.deepEqual([good.checked, good.roundTripOk, good.sameAsLive, good.cleaned], [2, 2, 2, 2]);
  assert.deepEqual([good.failed, good.differsFromLive, good.leftBehind], [[], [], []]);
  assert.ok(
    liveOk.writes.every((k) => k.startsWith('_restore-rehearsal/run1/')),
    'writes only under the scratch prefix',
  );
  assert.ok(
    liveOk.deletes.every((d) => d.Key.startsWith('_restore-rehearsal/') && d.VersionId),
    'deletes only scratch keys, by version',
  );
  assert.deepEqual(
    [...liveOk.store.keys()].sort(),
    ['pod/a.jpg', 'pod/b.jpg'],
    'nothing is left behind and no original moved',
  );

  // The live original is gone (the very case a restore is for): counted, not an error.
  const liveGone = memoryBucket({});
  const gone = await rehearse(liveGone, backedUp());
  assert.deepEqual([gone.roundTripOk, gone.noLiveOriginal, gone.sameAsLive], [2, 2, 0]);
  assert.deepEqual(gone.failed, []);

  // A live object that no longer matches its backup is surfaced, not swallowed.
  const drift = await rehearse(
    memoryBucket({ 'pod/a.jpg': photo('ZZZZ'), 'pod/b.jpg': photo('BBBB') }),
    backedUp(),
  );
  assert.deepEqual(drift.differsFromLive, ['pod/a.jpg']);

  // The live bucket refusing the write is a FAILURE — the restore path is what this measures.
  const refusesPut = await rehearse(memoryBucket({}, { failPut: true }), backedUp());
  assert.equal(refusesPut.checked, 0);
  assert.equal(refusesPut.failed.length, 2);
  assert.equal(refusesPut.cleaned, 0, 'nothing was written, so nothing is "cleaned"');

  // A cleanup that cannot delete says which scratch objects it left behind.
  const stuck = await rehearse(
    memoryBucket({ 'pod/a.jpg': photo('AAAA') }, { failDelete: true }),
    backedUp(),
  );
  assert.equal(stuck.leftBehind.length, 2);
  assert.ok(stuck.leftBehind.every((k) => k.startsWith('_restore-rehearsal/run1/')));

  // The limit bounds the work.
  const limited = await rehearseRestore({
    live: memoryBucket({}),
    backup: backedUp(),
    liveBucket: 'b',
    backupBucket: 'bk',
    prefix: 'objects/b/',
    runId: 'r',
    limit: 1,
  });
  assert.equal(limited.checked, 1);

  // Sealed copies: the name gives back key and size, and nothing that is not one parses as one.
  assert.equal(sealedName('pod/a.1.jpg', 10), 'pod/a.1.jpg.10.enc');
  assert.deepEqual(openName('pod/a.1.jpg.10.enc'), { Key: 'pod/a.1.jpg', Size: 10 });
  assert.equal(openName('pod/a.jpg'), null, 'a plain copy is never taken for a sealed one');
  // And the real thing, with a throwaway key pair: what leaves is not the photograph, only the private
  // key gets it back, and a missing certificate stops the file instead of sending it plain.
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'hm-seal-'));
  try {
    const pair = (n) => {
      const key = join(dir, `${n}.key`);
      const cert = join(dir, `${n}.pem`);
      openssl(
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=t',
          '-keyout',
          key,
          '-out',
          cert,
        ],
        '',
      );
      return { key, cert };
    };
    const owner = pair('owner');
    const other = pair('other');
    const original = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff]),
      Buffer.from('foto '.repeat(500)),
    ]);
    const sealed = seal(original, owner.cert);
    assert.equal(
      sealed.includes(Buffer.from('foto foto')),
      false,
      'the photograph is readable in the copy',
    );
    assert.deepEqual(unseal(sealed, owner.key), original);
    // A wrong key never gives the photograph back, but openssl does not always SAY so. Without
    // -recip, a key that fails to unwrap is replaced by a random one (its defence against padding
    // oracles), and about one time in 150 the garbage happens to end in valid padding and it exits
    // 0. Asserting the exit code made this check, and with it the CI gate, fail that often.
    let wrong = null;
    try {
      wrong = unseal(sealed, other.key);
    } catch (e) {
      assert.match(e.message, /openssl smime -decrypt failed/);
    }
    if (wrong) assert.notDeepEqual(wrong, original, 'a wrong key opened the copy');
    assert.throws(() => seal(original, join(dir, 'missing.pem')), /openssl smime -encrypt failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log('self-test ok');
  process.exit(0);
}

const dryRun = process.argv.includes('--dry-run');
const restore = process.argv.includes('--restore');
const need = (k) => {
  const v = process.env[k];
  if (!v) {
    console.error(`!! missing env ${k} — refusing to report a backup that did not happen`);
    process.exit(2);
  }
  return v;
};

const DEST = need('BACKUP_OFFSITE_DEST');
if (!DEST.startsWith('s3://')) {
  console.error(`!! BACKUP_OFFSITE_DEST=${DEST} is not an s3:// URL; object backup needs a bucket`);
  process.exit(2);
}
const CERT = process.env.BACKUP_OBJECTS_CERT || '';
const PRIVATE_KEY = process.env.BACKUP_OBJECTS_KEY || '';
const sealed = Boolean(CERT || PRIVATE_KEY);
if (sealed) {
  const needed = restore ? ['BACKUP_OBJECTS_KEY', PRIVATE_KEY] : ['BACKUP_OBJECTS_CERT', CERT];
  if (process.argv.includes('--rehearse-restore')) {
    console.error('!! the rehearsal needs plain copies: run it against the first provider');
    process.exit(2);
  }
  if (!needed[1] || !existsSync(needed[1])) {
    console.error(`!! ${needed[0]} is not a readable file; refusing to copy anything unencrypted`);
    process.exit(2);
  }
}
const [destBucket, ...destRest] = DEST.slice('s3://'.length).split('/');
// The DB dumps live under `db/`. Objects get their own prefix, so a prune aimed at one can
// never walk into the other.
const destPrefix = `${[
  ...destRest.filter(Boolean).slice(0, -1),
  sealed ? 'objects-enc' : 'objects',
].join('/')}/`.replace(/^\/+/, '');

let SRC;
try {
  SRC = sources(process.env);
} catch (e) {
  console.error(`!! ${e.message}`);
  process.exit(2);
}

const ENDPOINT = need('STORAGE_S3_ENDPOINT');
const REGION = process.env.STORAGE_S3_REGION || 'jkt-1';
const clientFor = ({ accessKeyId, secretAccessKey }) =>
  new S3Client({
    endpoint: ENDPOINT,
    region: REGION,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });

const dst = new S3Client({
  endpoint: process.env.BACKUP_S3_ENDPOINT || ENDPOINT,
  region: process.env.BACKUP_S3_REGION || REGION,
  forcePathStyle: true,
  credentials: {
    accessKeyId: need('BACKUP_S3_ACCESS_KEY_ID'),
    secretAccessKey: need('BACKUP_S3_SECRET_ACCESS_KEY'),
  },
});

const listAll = async (client, Bucket, Prefix) => {
  const out = [];
  let ContinuationToken;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }));
    for (const o of page.Contents || [])
      out.push({ Key: o.Key, Size: o.Size, when: Number(o.LastModified) });
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return out;
};

/*
 * Versioning on the SOURCE, because most object loss is not the bucket dying — it is one bad
 * DELETE or one overwrite, hours before anybody notices. With versioning on, the nightly copy
 * becomes the second line of defence rather than the only one.
 */
const enableVersioning = async (client, bucket) => {
  try {
    const cur = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }));
    if (cur.Status === 'Enabled') return 'already on';
    if (dryRun) return 'would enable (dry run)';
    await client.send(
      new PutBucketVersioningCommand({
        Bucket: bucket,
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    );
    return 'enabled';
  } catch (e) {
    // Not fatal. The copy below is the point of this script; versioning is the bonus, and some
    // S3 implementations refuse the call outright.
    return `unavailable (${e.name || e.message})`;
  }
};

/*
 * Retention rules on a bucket, for the evidence prefixes. Not fatal when refused, for the same
 * reason versioning is not: the copy is the point of this script and some S3 implementations
 * refuse the call outright. A refusal is printed, so it reads as a finding rather than as
 * silence — a dry run reports whether the rules are actually there.
 */
const ensureRetention = async (client, bucket, prefixes, days, idPrefix, retire = []) => {
  // This is the one place the nightly copy WRITES to a live bucket's lifecycle config (a merge
  // keyed by rule ID, never a replace). It is intended, but it is a mutation of the source of
  // truth made by a backup job, so it can be switched off: BACKUP_APPLY_LIFECYCLE=0 reports
  // the rules as managed elsewhere and leaves the bucket exactly as it is.
  if (process.env.BACKUP_APPLY_LIFECYCLE === '0') return 'skipped (BACKUP_APPLY_LIFECYCLE=0)';
  try {
    return await applyRules(client, bucket, evidenceRules({ prefixes, days, idPrefix }), {
      retire,
      dryRun,
    });
  } catch (e) {
    return `unavailable (${e.name || e.message})`;
  }
};

/*
 * `--rehearse-restore`: the restore journey for a few objects per bucket, to a scratch prefix,
 * compared and cleaned up (scripts/lib/restore-rehearsal.mjs). Exits 1 on any problem, so the
 * Deploy button that runs it is green only when a restore would actually work.
 */
if (process.argv.includes('--rehearse-restore')) {
  const runId = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  let problems = 0;
  for (const s of SRC) {
    const r = await rehearseRestore({
      live: clientFor(s),
      backup: dst,
      liveBucket: s.bucket,
      backupBucket: destBucket,
      prefix: `${destPrefix}${s.bucket}/`,
      runId,
      limit: Number(process.env.REHEARSE_LIMIT) || 5,
    });
    console.log(
      `[rehearse] ${s.bucket}: ${r.checked} restored to a scratch prefix, ${r.roundTripOk} read back ` +
        `identical, ${r.sameAsLive} identical to the live original` +
        (r.noLiveOriginal ? `, ${r.noLiveOriginal} no longer live` : '') +
        `, ${r.cleaned} cleaned up`,
    );
    for (const k of r.differsFromLive)
      console.error(`!! the backup differs from the live object ${s.bucket}/${k}`);
    for (const f of r.failed) console.error(`!! ${s.bucket}: ${f}`);
    for (const k of r.leftBehind) console.error(`!! scratch object left behind: ${s.bucket}/${k}`);
    problems += r.differsFromLive.length + r.failed.length + r.leftBehind.length;
  }
  console.log(
    problems
      ? `!! the rehearsal found ${problems} problem(s)`
      : '[rehearse] the copy restores byte-identical and leaves nothing behind',
  );
  process.exit(problems ? 1 : 0);
}

let totalDone = 0;
let totalTodo = 0;
const failures = [];

/*
 * The other direction, because a copy you have never moved back is a hope, not a backup — and
 * docs/DISASTER_RECOVERY.md has to be able to name a command for "get the photographs back".
 *
 * ONE RULE, AND IT IS THE OPPOSITE OF THE BACKUP'S: restore only writes keys that are MISSING.
 * A restore is run in a panic, usually onto a bucket that is partly alive; overwriting whatever
 * is already there with an older copy would turn a partial loss into a total one.
 */
if (restore) {
  for (const s of SRC) {
    const live = clientFor(s);
    const prefix = `${destPrefix}${s.bucket}/`;
    const have = new Set((await listAll(live, s.bucket)).map((o) => o.Key));
    // Where each copy is (`at`) and the live key it belongs to. A file rewritten at another size has
    // two sealed copies; the newer one is the file.
    const newest = new Map();
    for (const o of await listAll(dst, destBucket, prefix)) {
      const name = o.Key.slice(prefix.length);
      const file = sealed ? openName(name) : { Key: name, Size: o.Size };
      if (file && !(newest.get(file.Key)?.when > o.when)) {
        newest.set(file.Key, { ...file, at: o.Key, when: o.when });
      }
    }
    const backed = [...newest.values()];
    const todo = backed.filter((o) => !have.has(o.Key));
    totalTodo += todo.length;
    console.log(
      `[restore] ${s.bucket}: ${backed.length} in backup, ${have.size} already live, ` +
        `${todo.length} to put back`,
    );
    if (dryRun) {
      for (const o of todo.slice(0, 10)) console.log(`  would restore ${o.Key}`);
      continue;
    }
    const queue = [...todo];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let o = queue.shift(); o; o = queue.shift()) {
          try {
            const got = await dst.send(new GetObjectCommand({ Bucket: destBucket, Key: o.at }));
            const copy = Buffer.from(await got.Body.transformToByteArray());
            const body = sealed ? unseal(copy, PRIVATE_KEY) : copy;
            if (body.length !== o.Size)
              throw new Error(`${body.length} of ${o.Size} bytes came back`);
            await live.send(
              new PutObjectCommand({
                Bucket: s.bucket,
                Key: o.Key,
                // Buffered for the same reason as the backup direction above: a streamed body
                // becomes aws-chunked and this endpoint refuses it. A restore that fails on the
                // larger half is worse here than there.
                Body: body,
                ContentType: (sealed && got.Metadata?.type) || got.ContentType,
              }),
            );
            totalDone += 1;
          } catch (e) {
            failures.push(`${s.bucket}/${o.Key}: ${e.name === 'Error' ? e.message : e.name}`);
          }
        }
      }),
    );
  }
  console.log(`[restore] put back ${totalDone}/${totalTodo} across ${SRC.length} bucket(s)`);
  if (failures.length) {
    console.error(`!! ${failures.length} object(s) failed to restore:`);
    for (const f of failures.slice(0, 10)) console.error(`   ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

// The copies expire too (see the header): one rule per source bucket and evidence prefix.
const copyPrefixes = SRC.flatMap((s) =>
  EVIDENCE_PREFIXES.map((p) => `${destPrefix}${s.bucket}/${p}`),
);
console.log(
  `[objects] ${destBucket}: copies of ${EVIDENCE_PREFIXES.join(', ')} expire after ${EVIDENCE_BACKUP_DAYS}d — ` +
    (await ensureRetention(
      dst,
      destBucket,
      copyPrefixes,
      EVIDENCE_BACKUP_DAYS,
      'expire-backup-evidence',
    )),
);

for (const s of SRC) {
  const src = clientFor(s);
  console.log(`[objects] ${s.bucket}: versioning ${await enableVersioning(src, s.bucket)}`);
  console.log(
    `[objects] ${s.bucket}: ${EVIDENCE_PREFIXES.join(', ')} expire after ${EVIDENCE_DAYS}d — ` +
      (await ensureRetention(src, s.bucket, EVIDENCE_PREFIXES, EVIDENCE_DAYS, 'expire-evidence', [
        'expire-pod-uu-pdp',
      ])),
  );

  // One prefix per bucket. Two buckets can hold the same key and they are different files;
  // flattening them would let one silently overwrite the other in the backup.
  const prefix = `${destPrefix}${s.bucket}/`;
  const found = await listAll(src, s.bucket);
  const dest = new Map(
    (await listAll(dst, destBucket, prefix)).map((o) => [o.Key.slice(prefix.length), o.Size]),
  );
  // Sealed, the name itself says key and size, so the copy is there when its name is.
  const todo = sealed
    ? found.filter((o) => !dest.has(sealedName(o.Key, o.Size)))
    : plan(found, dest);
  totalTodo += todo.length;

  const bytes = todo.reduce((n, o) => n + (o.Size || 0), 0);
  console.log(
    `[objects] ${s.bucket}: ${found.length} object(s), ${dest.size} already at ` +
      `${destBucket}/${prefix}, ${todo.length} to copy (${(bytes / 1e6).toFixed(1)} MB)`,
  );

  if (dryRun) {
    for (const o of todo.slice(0, 10))
      console.log(`  would copy ${s.bucket}/${o.Key} (${o.Size}B)`);
    if (todo.length > 10) console.log(`  ...and ${todo.length - 10} more`);
    continue;
  }

  const copyOne = async (o) => {
    const got = await src.send(new GetObjectCommand({ Bucket: s.bucket, Key: o.Key }));
    const body = Buffer.from(await got.Body.transformToByteArray());
    if (sealed && body.length !== o.Size) throw new Error(`read ${body.length} of ${o.Size} bytes`);
    await dst.send(
      new PutObjectCommand({
        Bucket: destBucket,
        Key: prefix + (sealed ? sealedName(o.Key, o.Size) : o.Key),
        // Buffered, NOT streamed. Handing the SDK a stream makes it use aws-chunked transfer
        // encoding, and this endpoint rejects that: 11 of 41 objects came back
        // InvalidChunkSizeError while the 30 smaller ones went through, which is the worst
        // shape a bug can have — a backup that half works.
        //
        // ponytail: the whole object goes through memory. These are photographs and PDFs;
        // the largest bucket is 4.6 MB across 9 files. If anything here ever grows past a
        // few hundred MB, switch to @aws-sdk/lib-storage's Upload, which does real multipart
        // instead of chunked encoding. Named so the ceiling is not a surprise.
        Body: sealed ? seal(body, CERT) : body,
        ...(sealed
          ? { ContentType: 'application/octet-stream', Metadata: { type: got.ContentType ?? '' } }
          : { ContentType: got.ContentType }),
      }),
    );
    totalDone += 1;
  };

  // ponytail: four at a time. Sequential made a first run of a few thousand photos take half an
  // hour; four hides the round trips without pretending the box has bandwidth it does not.
  const queue = [...todo];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let o = queue.shift(); o; o = queue.shift()) {
        try {
          await copyOne(o);
        } catch (e) {
          // One unreadable object must not abandon the other nine thousand.
          failures.push(`${s.bucket}/${o.Key}: ${e.name === 'Error' ? e.message : e.name}`);
        }
      }
    }),
  );
}

if (dryRun) process.exit(0);

console.log(`[objects] copied ${totalDone}/${totalTodo} across ${SRC.length} bucket(s)`);
if (failures.length) {
  console.error(`!! ${failures.length} object(s) failed to copy:`);
  for (const f of failures.slice(0, 10)) console.error(`   ${f}`);
  process.exit(1);
}
