-- Accounts created or reset by a server admin start with a temporary
-- password: until the user's own client has replaced the key material
-- (must_change_password = 0 again) the account can do nothing else.
-- A disabled account cannot sign in and has no sessions.
ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
