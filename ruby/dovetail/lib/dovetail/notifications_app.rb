# frozen_string_literal: true

require "uri"
require_relative "endpoint"
require_relative "resource"

module Dovetail
  # The notification endpoints as a Rack app (ADR 0012), as the Node server has them:
  #
  # - `GET /?filter=unread|all|archived&before=<next>&limit=<n>`: a page of notifications, the
  #   newest first, as a JSON:API document with `meta.next` and `meta.unread`.
  # - `POST /read-all`: marks each unread notification as read.
  #
  # The user comes from the `Authorization: Bearer <token>` header and the `authenticate` hook.
  class NotificationsApp
    include Endpoint

    FILTERS = %w[unread all archived].freeze

    # `server` is a Dovetail::Server, or a proc that gives it.
    def initialize(server)
      @server = server
    end

    def call(env)
      server = resolve(@server)
      user = user_of(server, env)
      return refuse(401) unless user

      user_id = Resource.user_id(user)
      case [env["REQUEST_METHOD"], env["PATH_INFO"].to_s.delete_suffix("/")]
      in ["GET", ""] then list(server, user_id, env["QUERY_STRING"].to_s)
      in ["POST", "/read-all"] then answer(200, { "meta" => { "updated" => server.mark_all_read(user_id) } })
      else refuse(404)
      end
    end

    private

    def list(server, user_id, text)
      # A query must be ASCII: a client encodes each other character.
      return refuse(400, "Bad query") unless text.ascii_only?

      query = URI.decode_www_form(text).to_h
      filter = query.fetch("filter", "all")
      return refuse(400, "Unknown filter") unless FILTERS.include?(filter)

      page = server.notifications.list(user_id, filter: filter, before: query["before"],
                                                limit: Integer(query.fetch("limit", 20), exception: false) || 20)
      answer(200, { "data" => page[:data],
                    "meta" => { "next" => page[:next], "unread" => server.notifications.unread_count(user_id) } })
    end
  end
end
