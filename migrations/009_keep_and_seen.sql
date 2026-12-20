-- Messages are removed 30 days after they are sent; kept_at marks one to keep until unmarked.
ALTER TABLE messages ADD COLUMN kept_at timestamptz;
CREATE INDEX messages_created ON messages (created_at) WHERE kept_at IS NULL;
-- When each person was last online.
ALTER TABLE users ADD COLUMN last_seen_at timestamptz;
