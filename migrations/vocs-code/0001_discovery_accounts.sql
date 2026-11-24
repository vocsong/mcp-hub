-- Optional migration for the isolated staging Hub login database, not the Vocs Login identity
-- database or the production MCP Hub. The operator enrolls explicit subject-to-relay bindings.
CREATE TABLE hub_vocs_code_binding (
  binding_id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))
    CHECK (length(binding_id) = 32 AND binding_id NOT GLOB '*[^0-9a-f]*'),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  relay_account TEXT NOT NULL CHECK (
    relay_account = 'vocs-v1' OR
    (relay_account GLOB 'github:[1-9]*' AND length(relay_account) BETWEEN 8 AND 27
      AND substr(relay_account, 8) NOT GLOB '*[^0-9]*')
  ),
  retired_at INTEGER CHECK (retired_at IS NULL OR retired_at > 0),
  FOREIGN KEY (issuer, subject) REFERENCES hub_login_principal(issuer, subject) ON DELETE CASCADE
);
CREATE UNIQUE INDEX hub_vocs_code_binding_live_subject ON hub_vocs_code_binding(issuer, subject) WHERE retired_at IS NULL;
CREATE UNIQUE INDEX hub_vocs_code_binding_live_account ON hub_vocs_code_binding(issuer, relay_account) WHERE retired_at IS NULL;
-- A change of owner/account/authorization must use a new binding id. Retiring it is one-way.
CREATE TRIGGER hub_vocs_code_binding_immutable BEFORE UPDATE ON hub_vocs_code_binding
WHEN NEW.binding_id != OLD.binding_id OR NEW.issuer != OLD.issuer OR NEW.subject != OLD.subject
  OR NEW.relay_account != OLD.relay_account OR OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL
BEGIN SELECT RAISE(ABORT, 'Vocs Code binding is immutable'); END;
