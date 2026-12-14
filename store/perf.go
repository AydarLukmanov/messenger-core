package store

// Indexes for lookups the original schema didn't need (measured with TestPerfReport in store_perf_test.go).
func init() {
	migrations = append(migrations,
		// a message found by its ID alone, in any chat of an account: Telegram's "messages deleted" update
		// (DeleteMessagesByID, one lookup per deleted ID) and ChatOfMessage. Without it each lookup scans
		// every stored message while holding the store's only connection (200k messages: 7.3 ms → 0.01 ms).
		`CREATE INDEX IF NOT EXISTS messages_id ON messages(id)`,
	)
}
