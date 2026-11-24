/** Adapted from vocs.io@c26eea5:code/worker/oauth-object.ts. Private staging RPC only. */
import { DurableObject } from "cloudflare:workers";
import type { RegisteredClient } from "./config";
import {
  AuthorizationCoordinator,
  type AuthorizationRpc,
  type OAuthInput,
} from "./coordinator";
import { bindingIsCurrent, type BrowserIdentity } from "./directory";
import { createProtocol } from "./protocol";
import { OAuthSqlStore, OAuthUnavailable, OAUTH_LIMITS } from "./store";

interface Env {
  LOGIN_DB?: D1Database;
  VOCS_CODE_CONSENT_SECRET?: string;
}
const SWEEP_MS = 60_000;

export class DiscoveryAuthorization
  extends DurableObject<Env>
  implements AuthorizationRpc
{
  readonly #store: OAuthSqlStore;
  readonly #coordinator?: AuthorizationCoordinator;
  #calls = 0;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new OAuthSqlStore(ctx.storage);
    const { LOGIN_DB: db, VOCS_CODE_CONSENT_SECRET: secret } = env;
    if (db && secret && new TextEncoder().encode(secret).byteLength >= 32) {
      this.#coordinator = new AuthorizationCoordinator(
        this.#store,
        secret,
        createProtocol(db),
        (identity) => bindingIsCurrent(db, identity, identity),
      );
    }
  }
  consent(
    client: RegisteredClient,
    input: OAuthInput,
    identity: BrowserIdentity,
  ) {
    return this.#call((coordinator) =>
      coordinator.consent(client, input, identity),
    );
  }
  token(client: RegisteredClient, input: OAuthInput) {
    return this.#call((coordinator) => coordinator.token(client, input));
  }
  validate(client: RegisteredClient, audience: string, token: string) {
    return this.#call((coordinator) =>
      coordinator.validate(client, audience, token),
    );
  }
  connections(client: RegisteredClient, identity: BrowserIdentity) {
    return this.#call((coordinator) =>
      coordinator.connections(client, identity),
    );
  }
  disconnect(
    client: RegisteredClient,
    identity: BrowserIdentity,
    grantId: string,
  ) {
    return this.#call((coordinator) =>
      coordinator.disconnect(client, identity, grantId),
    );
  }
  async #call<T>(
    run: (coordinator: AuthorizationCoordinator) => Promise<T>,
  ): Promise<T> {
    const coordinator = this.#coordinator;
    if (!coordinator || this.#calls >= OAUTH_LIMITS.concurrent)
      throw new OAuthUnavailable();
    this.#calls++;
    try {
      // Schedule before any write so a crash after commit cannot strand expiring data.
      const soon = Date.now() + SWEEP_MS;
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > soon)
        await this.ctx.storage.setAlarm(soon);
      return await run(coordinator);
    } catch {
      throw new OAuthUnavailable();
    } finally {
      this.#calls--;
    }
  }
  async alarm(): Promise<void> {
    this.#store.prune();
    const expires = this.#store.nextExpiry();
    let next = expires === null ? null : expires * 1000;
    // A yielding operation may still have expiring rows to publish.
    if (this.#calls) next = Math.min(next ?? Infinity, Date.now() + SWEEP_MS);
    if (next !== null)
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, next));
  }
}
