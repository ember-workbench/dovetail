package dovetail

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"sync"
)

// ErrDocumentTooLarge is the error a store returns when a document reaches its size limit.
var ErrDocumentTooLarge = errors.New("the document reached its size limit")

const memoryDocumentLimit = 16 * 1024 * 1024

type documentKey struct {
	room string
	doc  string
}

type storedDocument struct {
	updates [][]byte
	bytes   int
}

// MemoryDocumentStore stores updates in one process. The zero value is ready to use.
// Each document has a limit of 16 MiB of base64 data.
type MemoryDocumentStore struct {
	mu   sync.RWMutex
	docs map[documentKey]*storedDocument
}

// Append adds an update after the existing updates of the document.
func (store *MemoryDocumentStore) Append(ctx context.Context, room, doc string, update []byte) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if store.docs == nil {
		store.docs = make(map[documentKey]*storedDocument)
	}
	key := documentKey{room: room, doc: doc}
	entry := store.docs[key]
	if entry == nil {
		entry = &storedDocument{}
	}
	size := max(1, base64.StdEncoding.EncodedLen(len(update)))
	if size > memoryDocumentLimit-entry.bytes {
		return ErrDocumentTooLarge
	}
	entry.updates = append(entry.updates, bytes.Clone(update))
	entry.bytes += size
	store.docs[key] = entry
	return nil
}

// Load returns copies of each committed update in append order.
func (store *MemoryDocumentStore) Load(ctx context.Context, room, doc string) ([][]byte, error) {
	store.mu.RLock()
	defer store.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	entry := store.docs[documentKey{room: room, doc: doc}]
	if entry == nil {
		return nil, nil
	}
	updates := make([][]byte, len(entry.updates))
	for index, update := range entry.updates {
		updates[index] = bytes.Clone(update)
	}
	return updates, nil
}
