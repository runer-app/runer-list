-- One row per device an account signed in from (E2EE §3.4). The client
-- picks device_id at random and sends it at every login, so a restart
-- finds its row and a new device makes one. notify is decided when the row
-- is made: false in the window after this migration, while every device
-- signs in with an id for the first time. notices_seen_at is how far this
-- device has read the other devices' notices.
CREATE TABLE devices (
    account_id      UUID NOT NULL REFERENCES accounts(id),
    device_id       BYTEA NOT NULL,
    first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    notify          BOOLEAN NOT NULL,
    notices_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, device_id)
);

-- The device a session signed in from; null for sessions from before.
ALTER TABLE sessions ADD COLUMN device_id BYTEA;
