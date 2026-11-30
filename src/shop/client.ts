import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

import {
  BANK_TOKEN_RE,
  validateBankOrigin,
  type MerchantOrder,
  type ProposalInfo,
  type ShopEvent,
  type ShopInfo,
  type ShopProduct,
} from './types';

const MAX_RESPONSE_BYTES = 3 * 1024 * 1024;
const IDEMPOTENCY_KEY_RE = /^[\x20-\x7e]{1,128}$/;

export class BankClientError extends Error {
  public readonly code: string;
  public readonly status?: number;

  constructor(code: string, status?: number) {
    super(`Bank request failed: ${code}`);
    this.name = 'BankClientError';
    this.code = code;
    this.status = status;
  }
}

export interface BankTransportOptions {
  token?: string;
  ca?: string;
  caCertPath?: string;
  timeoutMs?: number;
  attempts?: number;
  allowInsecureLocalSandbox?: boolean;
}

export interface BankRequestOptions {
  payload?: Record<string, unknown>;
  query?: Record<string, string | number | undefined>;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

function assertIdempotencyKey(key: string): void {
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new Error('Idempotency-Key must be 1 to 128 printable ASCII characters');
  }
}

function sendOnce(
  url: URL,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body: string | undefined,
  ca: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; raw: Buffer }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BankClientError('request_aborted'));
      return;
    }
    const isHttps = url.protocol === 'https:';
    const requester = isHttps ? https.request : http.request;
    const req = requester(
      url,
      {
        method,
        headers,
        timeout: timeoutMs,
        ...(isHttps && ca ? { ca } : {}),
        ...(signal ? { signal } : {}),
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new BankClientError('unexpected_redirect', status));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            overflow = true;
            req.destroy();
            reject(new BankClientError('invalid_response', status));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (!overflow) resolve({ status, raw: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', error => {
      if (signal?.aborted) {
        reject(new BankClientError('request_aborted'));
        return;
      }
      reject(error);
    });
    if (body !== undefined) req.write(body, 'utf8');
    req.end();
  });
}

export async function requestBank<T>(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  reqOpts: BankRequestOptions = {},
  transportOpts: BankTransportOptions = {},
): Promise<T> {
  const origin = validateBankOrigin(baseUrl, transportOpts.allowInsecureLocalSandbox);
  const timeoutMs = transportOpts.timeoutMs ?? 10_000;
  const attempts = transportOpts.attempts ?? 2;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000) {
    throw new Error('Invalid bounded request timeout');
  }
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3) {
    throw new Error('Invalid bounded retry attempts');
  }
  if (transportOpts.token !== undefined && !BANK_TOKEN_RE.test(transportOpts.token)) {
    throw new Error('A bound cb_ bot credential is required');
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (transportOpts.token !== undefined) {
    headers.Authorization = `Bearer ${transportOpts.token}`;
  }

  const body = reqOpts.payload !== undefined ? JSON.stringify(reqOpts.payload) : undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(body, 'utf8'));
  }
  if (reqOpts.idempotencyKey !== undefined) {
    assertIdempotencyKey(reqOpts.idempotencyKey);
    headers['Idempotency-Key'] = reqOpts.idempotencyKey;
  }

  const urlPath = path.startsWith('/') ? path : `/v2/${path}`;
  const url = new URL(`${origin}${urlPath}`);
  if (reqOpts.query) {
    for (const [k, v] of Object.entries(reqOpts.query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }

  const ca = transportOpts.ca ?? (transportOpts.caCertPath ? readFileSync(transportOpts.caCertPath, 'utf8') : undefined);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (reqOpts.signal?.aborted) {
      throw new BankClientError('request_aborted');
    }
    let status: number;
    let raw: Buffer;
    try {
      ({ status, raw } = await sendOnce(url, method, headers, body, ca, timeoutMs, reqOpts.signal));
    } catch (error) {
      if (error instanceof BankClientError) throw error;
      if (reqOpts.signal?.aborted) throw new BankClientError('request_aborted');
      if (attempt + 1 < attempts) continue;
      throw new BankClientError('transport_unavailable');
    }

    if ((status === 502 || status === 503 || status === 504) && attempt + 1 < attempts) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BankClientError('invalid_response', status);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new BankClientError('invalid_response', status);
    }
    const envelope = parsed as Record<string, unknown>;
    if (status === 200 && envelope.ok === true && 'data' in envelope) {
      return envelope.data as T;
    }
    const rawCode = envelope.error;
    const code =
      envelope.ok === false &&
      typeof rawCode === 'string' &&
      /^[A-Za-z0-9_]{1,64}$/.test(rawCode)
        ? rawCode
        : 'invalid_response';
    throw new BankClientError(code, status);
  }

  throw new BankClientError('transport_unavailable');
}

export class BankClient {
  private readonly baseUrl: string;
  private readonly transport: BankTransportOptions;

  constructor(baseUrl: string, token: string, options: Omit<BankTransportOptions, 'token'> = {}) {
    if (!BANK_TOKEN_RE.test(token)) {
      throw new Error('A bound cb_ bot credential is required');
    }
    this.baseUrl = validateBankOrigin(baseUrl, options.allowInsecureLocalSandbox);
    const { caCertPath, ...rest } = options;
    const ca = options.ca ?? (caCertPath ? readFileSync(caCertPath, 'utf8') : undefined);
    this.transport = { ...rest, ...(ca !== undefined ? { ca } : {}), token };
  }

  healthz(signal?: AbortSignal): Promise<{ ok: boolean; mode: string }> {
    return requestBank(this.baseUrl, 'GET', '/healthz', { signal }, { ...this.transport, token: undefined });
  }

  createShop(
    params: { name: string; category?: string },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ shop_id: string; account: string; name: string; version: number }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'shops/create',
      {
        payload: {
          name: params.name,
          ...(params.category !== undefined ? { category: params.category } : {}),
        },
        idempotencyKey,
        signal,
      },
      this.transport,
    );
  }

  getShop(shopId: string, signal?: AbortSignal): Promise<ShopInfo> {
    return requestBank(this.baseUrl, 'POST', 'shops/get', { payload: { shop_id: shopId }, signal }, this.transport);
  }

  updateShop(
    params: { shop_id: string; name?: string; category?: string; state?: 'open' | 'paused' },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ shop_id: string; version: number }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'shops/update',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }

  listProducts(shopId: string, signal?: AbortSignal): Promise<ShopProduct[]> {
    return requestBank(
      this.baseUrl,
      'POST',
      'shops/products/list',
      { payload: { shop_id: shopId }, signal },
      this.transport,
    );
  }

  putProduct(
    params: {
      shop_id: string;
      name: string;
      price: number;
      product_id?: string;
      categories?: string[];
      info?: Record<string, string>;
      image_id?: string | null;
      stock?: number | null;
      active?: boolean;
    },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ shop_id: string; product_id: string }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'shops/products/put',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }

  shopEvents(params: { shop_id: string; after?: number; limit?: number }, signal?: AbortSignal): Promise<ShopEvent[]> {
    return requestBank(this.baseUrl, 'POST', 'shops/events', { payload: params, signal }, this.transport);
  }

  uploadAsset(
    params: { shop_id: string; image_base64: string },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ image_id: string; sha256: string; width: number; height: number; bytes: number }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'assets/upload',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }

  openOrder(
    params: {
      shop_id: string;
      product_id: string;
      quantity?: number;
      requested_payer?: string | null;
      expires_minutes?: number;
    },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ order_id: string; payment_code: string; amount: number; expires: number }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'orders/open',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }

  merchantOrder(orderId: string, signal?: AbortSignal): Promise<MerchantOrder> {
    return requestBank(
      this.baseUrl,
      'POST',
      'orders/merchant',
      { payload: { order_id: orderId }, signal },
      this.transport,
    );
  }

  cancelOrder(
    orderId: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ order_id: string; state: string; version: number }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'orders/cancel',
      { payload: { order_id: orderId }, idempotencyKey, signal },
      this.transport,
    );
  }

  refundOrder(
    params: { order_id: string; amount: number },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ order_id: string; transaction_id: string; amount: number; refunded: number }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'orders/refund',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }

  fundShop(
    params: { shop_id: string; amount: number },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ shop_id: string; transaction_id: string; amount: number; balance_after: number }> {
    return requestBank(
      this.baseUrl,
      'POST',
      'orders/fund',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }

  createProposal(
    params: { shop_id: string; action: string; payload: Record<string, unknown> },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ProposalInfo> {
    return requestBank(
      this.baseUrl,
      'POST',
      'proposals/create',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }

  getProposal(proposalId: string, signal?: AbortSignal): Promise<ProposalInfo> {
    return requestBank(
      this.baseUrl,
      'POST',
      'proposals/get',
      { payload: { proposal_id: proposalId }, signal },
      this.transport,
    );
  }

  pendingProposals(signal?: AbortSignal): Promise<ProposalInfo[]> {
    return requestBank(this.baseUrl, 'POST', 'proposals/pending', { payload: {}, signal }, this.transport);
  }

  confirmProposal(
    params: { proposal_id: string; approved: boolean },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ProposalInfo> {
    return requestBank(
      this.baseUrl,
      'POST',
      'proposals/confirm',
      { payload: params, idempotencyKey, signal },
      this.transport,
    );
  }
}
