-- Phones that get push notifications. Tied to the sign-in: signing out (here or everywhere) or deactivation removes the phone with the session.
CREATE TABLE devices (
  token text PRIMARY KEY, -- the Firebase registration token; whoever registered it last owns it
  session_id bigint NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX devices_session_id ON devices (session_id);
