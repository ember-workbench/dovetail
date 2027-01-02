package dovetail_test

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/ember-workbench/dovetail/go"
)

func TestServerMount(t *testing.T) {
	t.Parallel()
	server, err := dovetail.New(dovetail.Options{})
	if err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.Handle("/dovetail/", http.StripPrefix("/dovetail", server))
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	checkStatus(t, mux, "/dovetail/ws", http.StatusUpgradeRequired)
	checkStatus(t, mux, "/health", http.StatusNoContent)

	var callers sync.WaitGroup
	for range 2 {
		callers.Go(func() {
			if err := server.Shutdown(t.Context()); err != nil {
				t.Errorf("Shutdown: %v", err)
			}
		})
	}
	callers.Wait()

	checkStatus(t, mux, "/dovetail/ws", http.StatusServiceUnavailable)
	checkStatus(t, mux, "/health", http.StatusNoContent)
}

func checkStatus(t *testing.T, handler http.Handler, path string, want int) {
	t.Helper()
	response := httptest.NewRecorder()
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
	handler.ServeHTTP(response, request)
	if response.Code != want {
		t.Errorf("GET %s: status %d, want %d", path, response.Code, want)
	}
}
