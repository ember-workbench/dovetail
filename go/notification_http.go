package dovetail

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

const jsonAPIContentType = "application/vnd.api+json"

func (server *Server) serveNotifications(w http.ResponseWriter, r *http.Request) bool {
	var method string
	var handle func(http.ResponseWriter, *http.Request, string)
	switch r.URL.Path {
	case "/notifications":
		method, handle = http.MethodGet, server.listNotifications
	case "/notifications/read-all":
		method, handle = http.MethodPost, server.readAllNotifications
	default:
		return false
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != method {
		w.Header().Set("Allow", method)
		writeNotificationError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return true
	}
	token, bearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !bearer {
		token = ""
	}
	who, accepted := server.authenticate(r.Context(), token)
	if !accepted || who == nil || who.ID == "" {
		writeNotificationError(w, http.StatusUnauthorized, "Unauthorized")
		return true
	}
	handle(w, r, who.ID)
	return true
}

type notificationPageResponse struct {
	Data []wireNotification `json:"data"`
	Meta struct {
		Next   *string `json:"next"`
		Unread int     `json:"unread"`
	} `json:"meta"`
}

func (server *Server) listNotifications(w http.ResponseWriter, r *http.Request, userID string) {
	query, ok := parseNotificationQuery(r.URL.Query())
	if !ok {
		writeNotificationError(w, http.StatusBadRequest, "Unknown filter")
		return
	}
	store := server.options.Notifications
	if store == nil {
		server.notificationHTTPError(w, errNotificationsUnavailable)
		return
	}
	page, err := store.List(r.Context(), userID, query)
	if err != nil {
		server.notificationHTTPError(w, fmt.Errorf("list notifications: %w", err))
		return
	}
	unread, err := store.UnreadCount(r.Context(), userID)
	if err != nil {
		server.notificationHTTPError(w, fmt.Errorf("count unread notifications: %w", err))
		return
	}
	response := notificationPageResponse{Data: make([]wireNotification, 0, len(page.Data))}
	for _, n := range page.Data {
		response.Data = append(response.Data, notificationResource(n))
	}
	if page.Next != "" {
		response.Meta.Next = &page.Next
	}
	response.Meta.Unread = unread
	if err := writeNotificationJSON(w, http.StatusOK, response); err != nil {
		server.notificationHTTPError(w, err)
	}
}

func parseNotificationQuery(values url.Values) (NotificationQuery, bool) {
	query := NotificationQuery{Before: values.Get("before"), Limit: 20}
	switch values.Get("filter") {
	case "":
		if values.Has("filter") {
			return NotificationQuery{}, false
		}
	case "all":
	case "unread":
		query.Filter = NotificationUnread
	case "archived":
		query.Filter = NotificationArchived
	default:
		return NotificationQuery{}, false
	}
	if values.Has("limit") {
		limit := strings.TrimSpace(values.Get("limit"))
		if limit == "" {
			query.Limit = 1
		} else if number, err := strconv.ParseFloat(limit, 64); err == nil && !math.IsNaN(number) && !math.IsInf(number, 0) {
			query.Limit = int(min(max(number, 1), 100))
		}
	}
	return query, true
}

func (server *Server) readAllNotifications(w http.ResponseWriter, r *http.Request, userID string) {
	changed, err := server.MarkAllRead(r.Context(), userID)
	if err != nil {
		server.notificationHTTPError(w, err)
		return
	}
	response := struct {
		Meta struct {
			Updated int `json:"updated"`
		} `json:"meta"`
	}{}
	response.Meta.Updated = changed
	if err := writeNotificationJSON(w, http.StatusOK, response); err != nil {
		server.notificationHTTPError(w, err)
	}
}

func (server *Server) notificationHTTPError(w http.ResponseWriter, err error) {
	if errors.Is(err, errNotificationsUnavailable) || errors.Is(err, errStopped) {
		writeNotificationError(w, http.StatusServiceUnavailable, "Service unavailable")
		return
	}
	server.report(err)
	writeNotificationError(w, http.StatusInternalServerError, "Internal error")
}

type notificationError struct {
	Status string `json:"status"`
	Title  string `json:"title"`
}

func writeNotificationError(w http.ResponseWriter, status int, title string) {
	response := struct {
		Errors []notificationError `json:"errors"`
	}{Errors: []notificationError{{Status: strconv.Itoa(status), Title: title}}}
	// Only strings are encoded in an error response.
	_ = writeNotificationJSON(w, status, response)
}

func writeNotificationJSON(w http.ResponseWriter, status int, response any) error {
	body, err := json.Marshal(response)
	if err != nil {
		return fmt.Errorf("encode notification response: %w", err)
	}
	w.Header().Set("Content-Type", jsonAPIContentType)
	w.WriteHeader(status)
	// The response is already committed if the client disconnects during Write.
	_, _ = w.Write(body)
	return nil
}
