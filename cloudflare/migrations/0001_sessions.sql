CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, video TEXT NOT NULL, started INTEGER NOT NULL,
  revision INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS date_idx ON sessions (started,id);
CREATE INDEX IF NOT EXISTS video_idx ON sessions (video,started,id);
