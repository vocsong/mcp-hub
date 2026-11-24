-- A client's lasting OAuth authorization. Consent and the code exchange still need a live
-- product session (hub_oauth_grant), and the exchange then creates this connection, which
-- no longer depends on that browser session. Every refresh and every access-token use rechecks
-- the connection, its principal and the principal's current grants on the primary, so a
-- revoked connection, suspended principal or removed grant fails closed whatever the
-- library's KV records still say.
CREATE TABLE hub_oauth_connection (
 id TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL,
 client_id TEXT NOT NULL, client_name TEXT, resource TEXT NOT NULL, scopes TEXT NOT NULL,
 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL,
 revoked_at INTEGER,
 FOREIGN KEY(issuer,subject) REFERENCES hub_login_principal(issuer,subject)
);
CREATE INDEX hub_oauth_connection_owner ON hub_oauth_connection(issuer,subject);
CREATE INDEX hub_oauth_connection_expiry ON hub_oauth_connection(expires_at);

-- Hashes of every issued access and refresh token. Validation requires the access row,
-- and revoking either kind revokes the whole connection.
CREATE TABLE hub_oauth_credential (
 token_hash TEXT PRIMARY KEY, connection_id TEXT NOT NULL, client_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')), expires_at INTEGER NOT NULL,
 FOREIGN KEY(connection_id) REFERENCES hub_oauth_connection(id) ON DELETE CASCADE
);
CREATE INDEX hub_oauth_credential_connection ON hub_oauth_credential(connection_id);
CREATE INDEX hub_oauth_credential_expiry ON hub_oauth_credential(expires_at);

-- The consented client's display name, captured at approval for the dashboard list.
ALTER TABLE hub_oauth_grant ADD COLUMN client_name TEXT;

-- Replaced by hub_oauth_credential: its rows cascaded away with the browser session.
DROP TABLE hub_oauth_token;
