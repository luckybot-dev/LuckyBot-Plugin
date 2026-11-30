#!/usr/bin/env node
/**
 * Enroll a verified Feishu robot with the Central Bank to obtain a scoped
 * merchant API token (`cb_...`) independent from `tavern.secret`.
 *
 * Usage:
 *   node scripts/enroll-merchant.mjs prepare --account b:<bot> [--no-approve-proposals]
 *   node scripts/enroll-merchant.mjs redeem --bank-url https://... --account b:<bot> --claim-secret <64-hex> [--ca-cert /path/to/ca.pem]
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const BOT_ACCOUNT_RE = /^b:[^\x00]{1,198}$/;
const CLAIM_SECRET_RE = /^[0-9a-f]{64}$/;
const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === 'no-approve-proposals' || key === 'allow-insecure-local-sandbox') {
      flags[key] = true;
      continue;
    }
    const val = args[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`Missing value for --${key}`);
    flags[key] = val;
    i += 1;
  }
  return flags;
}

function computeChallenge(account, claimSecret) {
  if (!BOT_ACCOUNT_RE.test(account)) {
    throw new Error('Expected --account starting with "b:"');
  }
  if (!CLAIM_SECRET_RE.test(claimSecret)) {
    throw new Error('Expected --claim-secret to be 64 lowercase hex characters');
  }
  const message = Buffer.concat([
    Buffer.from('central-bank:feishu-merchant:v1\0', 'utf8'),
    Buffer.from(account, 'utf8'),
    Buffer.from([0]),
    Buffer.from(claimSecret, 'hex'),
  ]);
  return createHash('sha256').update(message).digest('hex');
}

function validateOrigin(baseUrl, allowInsecureLocalSandbox) {
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('Provide only the bank origin URL, e.g. https://bank.example.invalid');
  }
  if (url.protocol !== 'https:' && !(allowInsecureLocalSandbox && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error('HTTPS is required (pass --allow-insecure-local-sandbox only for localhost tests)');
  }
  return baseUrl.replace(/\/$/, '');
}

function postJson(url, payload, caCertPath) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = JSON.stringify(payload);
    const isHttps = parsed.protocol === 'https:';
    const requester = isHttps ? https.request : http.request;
    const req = requester(
      parsed,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body, 'utf8')),
        },
        timeout: 10_000,
        ...(isHttps && caCertPath ? { ca: readFileSync(caCertPath, 'utf8') } : {}),
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error(`Refusing redirect (HTTP ${status})`));
          return;
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.write(body, 'utf8');
    req.end();
  });
}

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (subcommand === 'prepare') {
    const account = flags.account;
    if (!account) throw new Error('--account is required');
    const claimSecret = flags['claim-secret'] ?? randomBytes(32).toString('hex');
    const challenge = computeChallenge(account, claimSecret);
    const approveProposals = !flags['no-approve-proposals'];
    const command = `!领商户钥 ${challenge}${approveProposals ? ' 店主确认' : ''}`;
    console.log(JSON.stringify({
      account,
      claim_secret: claimSecret,
      challenge,
      feishu_command: command,
      note: 'Keep claim_secret private on this machine. Have the bot natively @ the bank bot in an allowed Feishu group with feishu_command, then run redeem within 5 minutes.',
    }, null, 2));
    return;
  }

  if (subcommand === 'redeem') {
    const bankUrl = flags['bank-url'];
    const account = flags.account;
    const claimSecret = flags['claim-secret'];
    if (!bankUrl || !account || !claimSecret) {
      throw new Error('--bank-url, --account, and --claim-secret are required');
    }
    const origin = validateOrigin(bankUrl, Boolean(flags['allow-insecure-local-sandbox']));
    computeChallenge(account, claimSecret);
    const res = await postJson(
      `${origin}/v2/registration/feishu-merchant`,
      { account, claim_secret: claimSecret },
      flags['ca-cert'],
    );
    console.log(res.text);
    if (res.status !== 200) process.exitCode = 1;
    return;
  }

  console.error('Usage: enroll-merchant.mjs <prepare|redeem> [flags]');
  process.exitCode = 2;
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
