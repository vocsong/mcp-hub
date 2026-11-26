-- Existing principals remain manual. Never infer eligibility from missing grants:
-- a principal who was never granted access and one whose grants were removed look alike.
ALTER TABLE hub_login_principal ADD COLUMN self_service INTEGER NOT NULL DEFAULT 0
  CHECK (self_service = 0 OR (self_service = 1 AND issuer = 'https://auth.vocs.io'));

-- Separate from operator grants so turning off the feature (or rolling back the Worker)
-- cannot mistake these for manual permissions. Operators can delete individual rows.
CREATE TABLE hub_self_service_permission (
  issuer TEXT NOT NULL CHECK (issuer = 'https://auth.vocs.io'),
  subject TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('dashboard:manage', 'models:read', 'speech:write', 'audio:read')),
  PRIMARY KEY (issuer, subject, permission),
  FOREIGN KEY (issuer, subject) REFERENCES hub_login_principal(issuer, subject) ON DELETE CASCADE
);

-- Only the verified production login callback can insert a new self-service principal.
-- Re-login uses ON CONFLICT DO NOTHING, so deleted grants are never recreated.
CREATE TRIGGER hub_self_service_first_login
AFTER INSERT ON hub_login_principal WHEN NEW.self_service = 1
BEGIN
  INSERT INTO hub_self_service_permission (issuer, subject, permission) VALUES
    (NEW.issuer, NEW.subject, 'dashboard:manage'),
    (NEW.issuer, NEW.subject, 'models:read'),
    (NEW.issuer, NEW.subject, 'speech:write'),
    (NEW.issuer, NEW.subject, 'audio:read');
END;
