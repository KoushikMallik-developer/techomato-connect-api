-- Huddle start and end lines in the chat: 'message' is a person's own text; the others are written by the server.
ALTER TABLE messages ADD COLUMN kind text NOT NULL DEFAULT 'message';
