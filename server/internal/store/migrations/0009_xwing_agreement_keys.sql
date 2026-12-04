-- Agreement keys are X-Wing public keys (E2EE §10): 1216 bytes. A database
-- holding the X25519 keys of an older server is refused before this runs
-- (store.ErrOldFormat), so the constraint always applies cleanly.
ALTER TABLE accounts
    ADD CONSTRAINT accounts_identity_agree_pub_xwing CHECK (octet_length(identity_agree_pub) = 1216);
