import { createHash, randomBytes } from 'node:crypto';

import { requestBank, type BankTransportOptions } from './client';
import { BOT_ACCOUNT_RE, CLAIM_SECRET_RE } from './types';

const DOMAIN_PREFIX = Buffer.from('central-bank:feishu-merchant:v1\0', 'utf8');

export interface RedeemFeishuMerchantResult {
  issued: boolean;
  account: string;
  credential_id: string;
  scopes: string[];
  token?: string;
}

export function generateClaimSecret(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Matches central_bank.merchant_keys.merchant_challenge(account, claim_secret)
 * byte-for-byte so Feishu group approval binds to the local claim secret.
 */
export function computeMerchantChallenge(account: string, claimSecret: string): string {
  if (!BOT_ACCOUNT_RE.test(account)) {
    throw new Error('Expected a robot bank account ID starting with "b:"');
  }
  if (!CLAIM_SECRET_RE.test(claimSecret)) {
    throw new Error('claimSecret must be 64 lowercase hexadecimal characters');
  }
  const message = Buffer.concat([
    DOMAIN_PREFIX,
    Buffer.from(account, 'utf8'),
    Buffer.from([0]),
    Buffer.from(claimSecret, 'hex'),
  ]);
  return createHash('sha256').update(message).digest('hex');
}

export function formatFeishuEnrollCommand(
  challenge: string,
  options: { approveProposals?: boolean } = {},
): string {
  if (!CLAIM_SECRET_RE.test(challenge)) {
    throw new Error('Invalid challenge hex string');
  }
  return options.approveProposals ? `!领商户钥 ${challenge} 店主确认` : `!领商户钥 ${challenge}`;
}

export async function redeemFeishuMerchant(
  bankBaseUrl: string,
  params: { account: string; claimSecret: string },
  options: BankTransportOptions = {},
): Promise<RedeemFeishuMerchantResult> {
  // Validate locally before sending so a malformed secret never crosses the wire.
  computeMerchantChallenge(params.account, params.claimSecret);
  return requestBank<RedeemFeishuMerchantResult>(
    bankBaseUrl,
    'POST',
    'registration/feishu-merchant',
    {
      payload: {
        account: params.account,
        claim_secret: params.claimSecret,
      },
    },
    options,
  );
}
