import type { RedisClientType } from 'redis';

import { sha256Hex } from './crypto.js';
import { RateLimitError } from './errors.js';
import type { Logger } from './logger.js';

export interface RateRule {
  /** Short name used in the storage key, e.g. "magic-link:ip". */
  name: string;
  limit: number;
  windowSeconds: number;
}

export interface WindowState {
  count: number;
  /** Seconds until the window resets. */
  resetInSeconds: number;
}

/**
 * Fixed-window counters (decisions.md D-05: Redis holds rate limits). Identifiers such as emails
 * and IPs are hashed before they reach storage, so the store never holds personal data.
 */
export interface RateLimitStore {
  /** Adds one to the counter and returns the new state. */
  increment(key: string, windowSeconds: number): Promise<WindowState>;
  /** Reads the counter without changing it. */
  peek(key: string): Promise<WindowState>;
  reset(key: string): Promise<void>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  readonly #windows = new Map<string, { count: number; resetAt: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  increment(key: string, windowSeconds: number): Promise<WindowState> {
    const now = this.#now();
    this.#prune(now);
    let entry = this.#windows.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowSeconds * 1000 };
      this.#windows.set(key, entry);
    }
    entry.count += 1;
    return Promise.resolve({
      count: entry.count,
      resetInSeconds: secondsUntil(entry.resetAt, now),
    });
  }

  peek(key: string): Promise<WindowState> {
    const now = this.#now();
    const entry = this.#windows.get(key);
    if (!entry || entry.resetAt <= now) return Promise.resolve({ count: 0, resetInSeconds: 0 });
    return Promise.resolve({
      count: entry.count,
      resetInSeconds: secondsUntil(entry.resetAt, now),
    });
  }

  reset(key: string): Promise<void> {
    this.#windows.delete(key);
    return Promise.resolve();
  }

  /** Keeps memory bounded when many distinct keys arrive. */
  #prune(now: number): void {
    if (this.#windows.size < 10_000) return;
    for (const [key, entry] of this.#windows) {
      if (entry.resetAt <= now) this.#windows.delete(key);
    }
  }
}

/** One round trip per hit: INCR, set the expiry on the first hit, and read the remaining TTL. */
const INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return { count, ttl }`;

export class RedisRateLimitStore implements RateLimitStore {
  readonly #client: RedisClientType;

  constructor(client: RedisClientType) {
    this.#client = client;
  }

  async increment(key: string, windowSeconds: number): Promise<WindowState> {
    const reply = (await this.#client.eval(INCREMENT_SCRIPT, {
      keys: [key],
      arguments: [String(windowSeconds * 1000)],
    })) as [number, number];
    return { count: reply[0], resetInSeconds: Math.max(1, Math.ceil(reply[1] / 1000)) };
  }

  async peek(key: string): Promise<WindowState> {
    const [value, ttl] = await Promise.all([this.#client.get(key), this.#client.pTTL(key)]);
    if (value === null) return { count: 0, resetInSeconds: 0 };
    return { count: Number(value), resetInSeconds: Math.max(1, Math.ceil(ttl / 1000)) };
  }

  async reset(key: string): Promise<void> {
    await this.#client.del(key);
  }
}

function secondsUntil(resetAt: number, now: number): number {
  return Math.max(1, Math.ceil((resetAt - now) / 1000));
}

/**
 * Applies rate rules. If the store fails (for example, Redis is down), the request is allowed and
 * a warning is logged: an outage must not stop customers from signing in or ordering.
 */
export class RateLimiter {
  readonly #store: RateLimitStore;
  readonly #logger: Logger;

  constructor(store: RateLimitStore, logger: Logger) {
    this.#store = store;
    this.#logger = logger;
  }

  static key(rule: RateRule, identifier: string): string {
    return `rl:${rule.name}:${sha256Hex(identifier.toLowerCase())}`;
  }

  /** Counts one attempt; throws 429 once the rule's limit is passed. */
  async hit(rule: RateRule, identifier: string): Promise<void> {
    const state = await this.#safe(() =>
      this.#store.increment(RateLimiter.key(rule, identifier), rule.windowSeconds),
    );
    if (state && state.count > rule.limit) throw new RateLimitError(state.resetInSeconds);
  }

  /** Throws 429 if the rule is already at its limit, without counting this attempt. */
  async check(rule: RateRule, identifier: string): Promise<void> {
    const state = await this.#safe(() => this.#store.peek(RateLimiter.key(rule, identifier)));
    if (state && state.count >= rule.limit) throw new RateLimitError(state.resetInSeconds);
  }

  async reset(rule: RateRule, identifier: string): Promise<void> {
    await this.#safe(() => this.#store.reset(RateLimiter.key(rule, identifier)));
  }

  async #safe<T>(operation: () => Promise<T>): Promise<T | undefined> {
    try {
      return await operation();
    } catch (error: unknown) {
      this.#logger.warn({ err: error }, 'Rate limit store unavailable; allowing the request');
      return undefined;
    }
  }
}
