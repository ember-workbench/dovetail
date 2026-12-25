# frozen_string_literal: true

require "json"
require "uri"

module Dovetail
  # The notification endpoints as a Rack app (ADR 0012), as the Node server has them:
  #
  # - `GET /?filter=unread|all|archived&before=<next>&limit=<n>`: a page of notifications, the
  #   newest first, as a JSON:API document with `meta.next` and `meta.unread`.
  # - `POST /read-all`: marks each unread notification as read.
  #
  # The user comes from the `Authorization: Bearer <token>` header and the `authenticate` hook.
  class NotificationsApp
    JSON_API = { "content-type" => "application/vnd.api+json" }.freeze
    FILTERS = %w[unread all archived].freeze

    # `server` is a Dovetail::Server, or a proc that gives it.
    def initialize(server)
      @server = server
    end

    def call(env)
      server = @server.respond_to?(:call) ? @server.call : @server
      header = env["HTTP_AUTHORIZATION"].to_s
      user = server.authenticate(header.start_with?("Bearer ") ? header.delete_prefix("Bearer ") : nil)
      return error(401, "Unauthorized") unless user

      user_id = (user.respond_to?(:id) ? user.id : user[:id] || user["id"]).to_s
      case [env["REQUEST_METHOD"], env["PATH_INFO"].to_s.delete_suffix("/")]
      in ["GET", ""] then list(server, user_id, env["QUERY_STRING"].to_s)
      in ["POST", "/read-all"] then answer(200, { "meta" => { "updated" => server.mark_all_read(user_id) } })
      else error(404, "Not found")
      end
    end

    private

    def list(server, user_id, text)
      # A query must be ASCII: a client encodes each other character.
      return error(400, "Bad query") unless text.ascii_only?

      query = URI.decode_www_form(text).to_h
      filter = query.fetch("filter", "all")
      return error(400, "Unknown filter") unless FILTERS.include?(filter)

      page = server.notifications.list(user_id, filter: filter, before: query["before"],
                                                limit: Integer(query.fetch("limit", 20), exception: false) || 20)
      answer(200, { "data" => page[:data],
                    "meta" => { "next" => page[:next], "unread" => server.notifications.unread_count(user_id) } })
    end

    def answer(status, body) = [status, JSON_API.dup, [JSON.generate(body)]]
    def error(status, title) = answer(status, { "errors" => [{ "status" => status.to_s, "title" => title }] })
  end
end
