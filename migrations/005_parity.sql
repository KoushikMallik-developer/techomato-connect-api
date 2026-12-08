-- Slack parity: profile status and photo, away, paused notifications, starred conversations,
-- scheduled messages, reminders and link previews.
ALTER TABLE users
  ADD COLUMN status_emoji text,
  ADD COLUMN status_expires_at timestamptz,
  ADD COLUMN avatar_key text,
  ADD COLUMN away_manual boolean NOT NULL DEFAULT false,
  ADD COLUMN paused_until timestamptz;

ALTER TABLE members ADD COLUMN starred boolean NOT NULL DEFAULT false;

CREATE TABLE scheduled_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  parent_id bigint REFERENCES messages(id) ON DELETE CASCADE,
  body text NOT NULL,
  send_at timestamptz NOT NULL,
  client_id uuid NOT NULL DEFAULT gen_random_uuid(), -- a retried send after a crash is de-duplicated
  error text, -- set when sending failed for good (left the channel, archived); kept so nothing is lost silently
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_due ON scheduled_messages (send_at) WHERE error IS NULL;
CREATE INDEX scheduled_user ON scheduled_messages (user_id, send_at);

CREATE TABLE reminders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  remind_at timestamptz NOT NULL,
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reminders_due ON reminders (remind_at) WHERE done_at IS NULL;
CREATE INDEX reminders_user ON reminders (user_id, remind_at DESC);

CREATE TABLE link_previews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  url text NOT NULL UNIQUE,
  title text,
  description text,
  site text,
  image_key text,
  failed boolean NOT NULL DEFAULT false,
  fetched_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE messages
  ADD COLUMN preview_url text,
  ADD COLUMN preview_hidden boolean NOT NULL DEFAULT false;
