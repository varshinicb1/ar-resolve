-- Second sign-in step (DenyFix 1.7, ADR 0131). A session records how its second step was met:
-- 'totp' (a code from the person's authenticator) or 'idp:<amr>' (the identity provider reported
-- multi-factor sign-in). NULL means only the first step happened.
ALTER TABLE sessions ADD COLUMN second_factor TEXT;
ALTER TABLE sessions ADD COLUMN second_step_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE web_sessions ADD COLUMN second_factor TEXT;
ALTER TABLE web_sessions ADD COLUMN second_step_failures INTEGER NOT NULL DEFAULT 0;

-- RFC 6238 authenticator secrets. last_step stops a code from being used twice.
CREATE TABLE user_totp (
  user_id TEXT PRIMARY KEY REFERENCES users,
  secret_b32 TEXT NOT NULL,
  synthetic INTEGER NOT NULL CHECK (synthetic IN (0,1)),
  created_at TEXT NOT NULL,
  last_step INTEGER NOT NULL DEFAULT 0
);
