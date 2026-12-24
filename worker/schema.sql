-- One row per network per payload and firmware. Only keyed hashes are stored, never raw IPs.
-- Votes have no expiry: a vote stands until its network changes or withdraws it.
CREATE TABLE IF NOT EXISTS votes (
  network TEXT NOT NULL,
  wide_range TEXT NOT NULL,
  payload TEXT NOT NULL,
  firmware TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('works', 'broken')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (network, payload, firmware)
);

CREATE INDEX IF NOT EXISTS votes_counting
  ON votes (payload, firmware, wide_range, updated_at);

-- Rate-limit log. Rows older than an hour are pruned on every write.
CREATE TABLE IF NOT EXISTS vote_events (
  network TEXT NOT NULL,
  payload TEXT NOT NULL,
  firmware TEXT NOT NULL,
  asn INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('new', 'change', 'withdraw')),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS vote_events_network
  ON vote_events (network, created_at);

CREATE INDEX IF NOT EXISTS vote_events_asn
  ON vote_events (payload, firmware, asn, created_at);
