import * as v from 'valibot';

export const BANK_TOKEN_RE = /^cb_[0-9a-f]{32}_[0-9a-f]{64}$/;
export const BOT_ACCOUNT_RE = /^b:[^\x00]{1,198}$/;
export const CLAIM_SECRET_RE = /^[0-9a-f]{64}$/;

const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export function validateBankOrigin(
  baseUrl: string,
  allowInsecureLocalSandbox = false,
): string {
  const trimmed = baseUrl.trim();
  if (!trimmed || trimmed !== baseUrl || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Invalid bankBaseUrl: control characters or surrounding whitespace forbidden');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid bankBaseUrl: must be a valid http/https origin');
  }
  if (
    !parsed.hostname ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
  ) {
    throw new Error('A fixed bank origin without credentials, query, or fragment is required');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('bankBaseUrl must not include a path');
  }
  if (parsed.protocol !== 'https:' && !(allowInsecureLocalSandbox && LOCAL_HOSTS.has(parsed.hostname))) {
    throw new Error('HTTP is only allowed for explicit local sandbox tests');
  }
  return trimmed.replace(/\/$/, '');
}

export const ShopConfigSchema = v.pipe(
  v.object({
    enabled: v.optional(v.boolean(), false),
    bankBaseUrl: v.optional(v.pipe(v.string(), v.trim()), ''),
    bankToken: v.optional(v.string(), ''),
    caCertPath: v.optional(v.pipe(v.string(), v.trim())),
    notifyChatIds: v.optional(v.array(v.pipe(v.string(), v.nonEmpty())), []),
    pollIntervalMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(5_000), v.maxValue(3_600_000)), 15_000),
    requestTimeoutMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1_000), v.maxValue(60_000)), 10_000),
    allowMoneyTools: v.optional(v.boolean(), false),
    allowProposals: v.optional(v.boolean(), false),
    allowInsecureLocalSandbox: v.optional(v.boolean(), false),
  }),
  v.check(conf => {
    if (!conf.enabled) return true;
    try {
      validateBankOrigin(conf.bankBaseUrl, conf.allowInsecureLocalSandbox);
    } catch {
      return false;
    }
    return BANK_TOKEN_RE.test(conf.bankToken);
  }, 'shop.bankBaseUrl (valid HTTPS origin) and shop.bankToken (cb_...) are required when shop plugin is enabled'),
);

export type ShopPluginConfig = v.InferOutput<typeof ShopConfigSchema>;

export const ShopChatConfigSchema = v.object({
  enabled: v.optional(v.boolean()),
  defaultShopId: v.optional(v.pipe(v.string(), v.trim())),
});

export type ShopChatConfig = v.InferOutput<typeof ShopChatConfigSchema>;

export interface ShopMember {
  account: string;
  role: 'owner' | 'operator';
}

export interface ShopInfo {
  shop_id: string;
  name: string;
  category: string;
  state: 'open' | 'paused' | 'closed';
  version: number;
  members: ShopMember[];
  income_rule: [string, number][] | null;
  balance: number;
}

export interface ShopProduct {
  id: string;
  shop_id: string;
  name: string;
  price: number;
  categories: string[];
  info: Record<string, string>;
  image_id: string | null;
  stock: number | null;
  active: boolean;
}

export interface ShopEvent {
  sequence: number;
  id: string;
  shop_id: string;
  order_id: string | null;
  kind: string;
  payload: Record<string, unknown>;
  created: number;
}

export interface OrderSnapshot {
  name: string;
  price: number;
  image_id?: string | null;
  categories: string[];
  info: Record<string, string>;
}

export interface MerchantOrder {
  order_id: string;
  shop_id: string;
  snapshot: OrderSnapshot;
  amount: number;
  quantity: number;
  state: 'pending' | 'paid' | 'cancelled' | 'expired';
  requested_payer: string | null;
  payer: string | null;
  refunded: number;
  version: number;
  created: number;
  expires: number;
}

export interface ProposalConfirmation {
  account: string;
  approved: number;
}

export interface ProposalInfo {
  proposal_id: string;
  shop_id: string;
  action: 'income' | 'operators' | 'withdraw' | 'close' | 'transfer';
  payload: Record<string, unknown>;
  owners: string[];
  current_owners: string[];
  shop_version: number;
  state: 'pending' | 'executed' | 'rejected' | 'expired' | 'stale';
  expires: number;
  confirmations: ProposalConfirmation[];
}
