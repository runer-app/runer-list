-- What is left of a list its owner deleted: the owner's signature over "this
-- list is deleted" (E2EE §8.5), which their other devices ask for when the
-- list is gone. The account is there so the rows go with it; n is the order,
-- so the oldest can go first (store.maxDeletions).
CREATE TABLE list_deletions (
    list_id    TEXT PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    sig        BYTEA NOT NULL,
    n          BIGINT GENERATED ALWAYS AS IDENTITY
);

CREATE INDEX list_deletions_account_idx ON list_deletions (account_id, n);
