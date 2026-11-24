/** Adapted from vocs.io@c26eea5:code/worker/oauth-store.ts.
 * The pinned provider's four-method storage contract, backed by revisioned SQLite, not KV.
 * Crypto may await; publication is one synchronous compare-and-commit. No credentials are cached
 * between operations and a swallowed provider storage error can never publish partial state. */

export interface OAuthRecord {
  key: string;
  value: string;
  metadata?: unknown;
  expiresAt: number;
}
export interface OAuthPutOptions {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown;
}
export interface OAuthKv {
  get(key: string): Promise<string | null>;
  get<T>(key: string, options: "json" | { type: "json" }): Promise<T | null>;
  put(key: string, value: string, options?: OAuthPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{
    keys: { name: string; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export const OAUTH_LIMITS = {
  records: 50_000,
  bytes: 8 * 1024 * 1024,
  recordBytes: 64 * 1024,
  attempts: 4,
  concurrent: 4,
  operationMs: 10_000,
} as const;
const encoder = new TextEncoder();
export class OAuthUnavailable extends Error {
  constructor() {
    super("Vocs Code OAuth unavailable");
  }
}
type SqlRow = { key: string; value: string; metadata: string; expires: number };

export class OAuthSqlStore {
  readonly #sql: SqlStorage;
  readonly #atomic: DurableObjectStorage["transactionSync"];
  constructor(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {
    this.#sql = storage.sql;
    this.#atomic = storage.transactionSync.bind(storage);
    this.#atomic(() => {
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS oauth_meta (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), revision INTEGER NOT NULL,
        count INTEGER NOT NULL, bytes INTEGER NOT NULL, client TEXT);
        INSERT OR IGNORE INTO oauth_meta VALUES (1, 0, 0, 0, NULL);
        CREATE TABLE IF NOT EXISTS oauth_records (
          key TEXT PRIMARY KEY, value TEXT NOT NULL, metadata TEXT NOT NULL,
          expires INTEGER NOT NULL, bytes INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_records(expires);`);
    });
  }
  client(): string | null {
    return this.#sql
      .exec<{ client: string | null }>("SELECT client FROM oauth_meta")
      .one().client;
  }
  revision(): number {
    return this.#sql
      .exec<{ revision: number }>("SELECT revision FROM oauth_meta")
      .one().revision;
  }
  read(key: string): OAuthRecord | null {
    const row = this.#sql
      .exec<SqlRow>(
        "SELECT key, value, metadata, expires FROM oauth_records WHERE key = ?",
        key,
      )
      .toArray()[0];
    return row ? this.#record(row) : null;
  }
  scan(
    prefix: string,
    after = "",
    limit: number = OAUTH_LIMITS.records,
    now = 0,
  ): OAuthRecord[] {
    return this.#sql
      .exec<SqlRow>(
        `SELECT key, value, metadata, expires FROM oauth_records
         WHERE key >= ? AND key < ? AND key > ? AND expires > ? ORDER BY key LIMIT ?`,
        prefix,
        prefix + "\uffff",
        after,
        now,
        limit,
      )
      .toArray()
      .map((row) => this.#record(row));
  }
  nextExpiry(): number | null {
    return this.#sql
      .exec<{ expiry: number | null }>(
        "SELECT MIN(expires) AS expiry FROM oauth_records",
      )
      .one().expiry;
  }
  #record(row: SqlRow): OAuthRecord {
    return {
      key: row.key,
      value: row.value,
      metadata: JSON.parse(row.metadata),
      expiresAt: row.expires,
    };
  }
  /** No await inside this boundary. The DO output gate confirms disk before releasing the RPC.
   * The preregistered public client lives outside the expiring provider rows. It can only be pinned
   * once; a new registration snapshot must use a fresh DO name, never rewrite this authority. */
  commit(
    revision: number,
    changes: ReadonlyMap<string, OAuthRecord | null>,
    registered?: string,
  ): boolean {
    return this.#atomic(() => {
      const meta = this.#sql
        .exec<{
          revision: number;
          count: number;
          bytes: number;
          client: string | null;
        }>("SELECT revision, count, bytes, client FROM oauth_meta")
        .one();
      if (
        meta.revision !== revision ||
        (registered !== undefined &&
          meta.client !== null &&
          meta.client !== registered)
      )
        return false;
      const now = Date.now() / 1000;
      for (const record of changes.values()) {
        if (record && record.expiresAt <= now) return false;
      }
      let count = meta.count,
        bytes = meta.bytes;
      const expired = this.#sql
        .exec<{ bytes: number }>(
          "DELETE FROM oauth_records WHERE expires <= ? RETURNING bytes",
          now,
        )
        .toArray();
      count -= expired.length;
      bytes -= expired.reduce((sum, row) => sum + row.bytes, 0);
      for (const [key, record] of changes) {
        if (key.startsWith("client:")) throw new OAuthUnavailable();
        const old = this.#sql
          .exec<{ bytes: number }>(
            "SELECT bytes FROM oauth_records WHERE key = ?",
            key,
          )
          .toArray()[0];
        if (old) {
          count--;
          bytes -= old.bytes;
        }
        if (record) {
          const metadata = JSON.stringify(record.metadata ?? null);
          const size = encoder.encode(key + record.value + metadata).byteLength;
          if (
            size > OAUTH_LIMITS.recordBytes ||
            !Number.isSafeInteger(record.expiresAt)
          )
            throw new OAuthUnavailable();
          this.#sql.exec(
            "INSERT OR REPLACE INTO oauth_records (key, value, metadata, expires, bytes) VALUES (?, ?, ?, ?, ?)",
            key,
            record.value,
            metadata,
            record.expiresAt,
            size,
          );
          count++;
          bytes += size;
        } else this.#sql.exec("DELETE FROM oauth_records WHERE key = ?", key);
      }
      if (count > OAUTH_LIMITS.records || bytes > OAUTH_LIMITS.bytes)
        throw new OAuthUnavailable();
      const client = meta.client ?? registered ?? null;
      if (changes.size || expired.length || client !== meta.client) {
        if (!Number.isSafeInteger(revision + 1)) throw new OAuthUnavailable();
        this.#sql.exec(
          "UPDATE oauth_meta SET revision = ?, count = ?, bytes = ?, client = ? WHERE singleton = 1",
          revision + 1,
          count,
          bytes,
          client,
        );
      }
      return true;
    });
  }
  prune(): void {
    this.commit(this.revision(), new Map());
  }
}

/** A null base forbids all storage access, for protocol metadata/OPTIONS only. */
export class OAuthOverlay implements OAuthKv {
  readonly changes = new Map<string, OAuthRecord | null>();
  readonly #reads = new Map<string, OAuthRecord | null>();
  readonly #observed = new Map<string, OAuthRecord | null>();
  readonly #base: OAuthSqlStore | null;
  readonly #client: OAuthRecord | undefined;
  #fault = false;
  #closed = false;
  constructor(base: OAuthSqlStore | null, client?: OAuthRecord) {
    this.#base = base;
    this.#client = client;
  }

  get(key: string): Promise<string | null>;
  get<T>(key: string, options: "json" | { type: "json" }): Promise<T | null>;
  async get(
    key: string,
    options?: "json" | { type: "json" },
  ): Promise<unknown> {
    return this.#guard(() => {
      const record = this.peek(key);
      if (!this.#observed.has(key)) this.#observed.set(key, record);
      if (!record) return null;
      return options === "json" || options?.type === "json"
        ? JSON.parse(record.value)
        : record.value;
    });
  }
  peek(key: string): OAuthRecord | null {
    return this.#guard(() => {
      const base = this.#storage();
      if (key.startsWith("client:"))
        return this.#client?.key === key ? this.#client : null;
      if (this.changes.has(key))
        return this.#live(this.changes.get(key) ?? null);
      if (!this.#reads.has(key))
        this.#reads.set(key, this.#live(base.read(key)));
      return this.#live(this.#reads.get(key) ?? null);
    });
  }
  observed(key: string): OAuthRecord | null {
    return this.#observed.get(key) ?? null;
  }
  async put(
    key: string,
    value: string,
    options: OAuthPutOptions = {},
  ): Promise<void> {
    this.#guard(() => {
      if (!this.#base || key.startsWith("client:"))
        throw new OAuthUnavailable();
      if (key.startsWith("grant:") && this.peek(`revoked:${key}`))
        throw new OAuthUnavailable();
      const expiresAt =
        options.expiration ??
        Math.floor(Date.now() / 1000) + (options.expirationTtl ?? 0);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() / 1000)
        throw new OAuthUnavailable();
      this.changes.set(key, {
        key,
        value,
        metadata: options.metadata,
        expiresAt,
      });
    });
  }
  async delete(key: string): Promise<void> {
    this.#guard(() => {
      if (!this.#base || key.startsWith("client:"))
        throw new OAuthUnavailable();
      if (key.startsWith("grant:")) {
        const old = this.peek(key);
        if (old) {
          const tombstone = `revoked:${key}`;
          this.changes.set(tombstone, {
            key: tombstone,
            value: "1",
            expiresAt: old.expiresAt,
          });
        }
      }
      this.changes.set(key, null);
    });
  }
  async list(
    options: { prefix?: string; cursor?: string; limit?: number } = {},
  ) {
    return this.#guard(() => {
      const base = this.#storage();
      const { prefix = "", cursor = "" } = options;
      const limit = Math.min(options.limit ?? 1000, 1000);
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new OAuthUnavailable();
      const staged = [...this.changes].filter(
        ([key]) => key.startsWith(prefix) && key > cursor,
      );
      const now = Date.now() / 1000;
      // Fetch one extra row for pagination, plus room for staged changes that hide base rows.
      const all = new Map(
        base
          .scan(prefix, cursor, limit + 1 + staged.length, now)
          .map((record) => [record.key, record]),
      );
      for (const [key, record] of staged) {
        if (record && record.expiresAt > now) all.set(key, record);
        else all.delete(key);
      }
      const rows = [...all.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
      const page = rows.slice(0, limit);
      const complete = rows.length <= limit;
      return {
        keys: page.map((record) => ({
          name: record.key,
          metadata: record.metadata,
        })),
        list_complete: complete,
        ...(!complete ? { cursor: page[page.length - 1]!.key } : {}),
      };
    });
  }
  /** Called even for an OAuth error response: replay-driven revocation must still commit. */
  ready(): boolean {
    if (this.#fault || this.#closed) throw new OAuthUnavailable();
    // Authority that expired while crypto yielded cannot authorize publication.
    const now = Date.now() / 1000;
    for (const entries of [this.#reads, this.changes]) {
      for (const record of entries.values())
        if (record && record.expiresAt <= now) return false;
    }
    return true;
  }
  close(): void {
    this.#closed = true;
  }
  #storage(): OAuthSqlStore {
    if (!this.#base) throw new OAuthUnavailable();
    return this.#base;
  }
  #live(record: OAuthRecord | null): OAuthRecord | null {
    return record && record.expiresAt > Date.now() / 1000 ? record : null;
  }
  #guard<T>(run: () => T): T {
    try {
      if (this.#closed) throw new OAuthUnavailable();
      return run();
    } catch (error) {
      this.#fault = true;
      throw error;
    }
  }
}
