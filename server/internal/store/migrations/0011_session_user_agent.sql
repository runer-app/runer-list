-- The app version and system the session signed in from, such as
-- "Runer/0.5.5 (windows)" (E2EE §3.4); null when the login didn't say.
ALTER TABLE sessions ADD COLUMN user_agent TEXT;
