# frozen_string_literal: true

module Dovetail
  module Rails
    # The options of the server of a Rails app. Each one is an option of `Dovetail::Server`.
    class Configuration
      OPTIONS = %i[authenticate authorize handle_write docs merge_updates notifications limits
                   awareness_timeout fanout feed_log on_error on_session_end allow_anonymous
                   validate_update authorize_awareness on_warning].freeze

      attr_accessor(*OPTIONS)

      # The threads that run the frames of the WebSocket and SSE connections. Default 4, as the
      # worker pool of ActionCable. Each thread can use one database connection.
      attr_accessor :endpoint_workers

      # The store of `Dovetail::Rails.jobs`. Default: `CacheJobStore` on `Rails.cache`.
      attr_accessor :job_store

      # The store of `Dovetail::Rails.tiles`. Default: `CacheTileStore` on `Rails.cache`.
      attr_accessor :tile_store
      # The shortest time in seconds between two messages of one tile. Default: 1.
      attr_accessor :tile_throttle

      # The store of `Dovetail::Rails.audit`. Default: `RecordAuditStore`, in the database.
      attr_accessor :audit_store
      # The fields whose values do not go into an audit event: a list of names, or a proc.
      # Default: a name with `password`, `secret`, `token` or `key`.
      attr_accessor :audit_redact

      # The store of `Dovetail::Rails.locks`. Default: `CacheLockStore` on `Rails.cache`.
      attr_accessor :lock_store
      # The seconds that a record lock lasts with no renew. Default 30.
      attr_accessor :lock_ttl
      # A proc that gets `(user, lock)` and says if the user can take the lock from its holder.
      # Default: no user can.
      attr_accessor :lock_take_over

      # The store of `Dovetail::Rails.comments`. Default: `RecordCommentStore`, in the database.
      attr_accessor :comment_store
      # A proc that gets `(user, comment)` and says if the user can change and delete the comment
      # of another user. Default: no user can.
      attr_accessor :comment_moderate
      # False sends no notification for a mention or a reply. Default true.
      attr_accessor :comment_notify

      # The store of `Dovetail::Rails.ai`. Default: `CacheAiStore` on `Rails.cache`.
      attr_accessor :ai_store
      # The shortest time in seconds between two messages with new text of one response.
      # Default 0.05.
      attr_accessor :ai_throttle
      # A proc that gets `(user, response)` and says if the user can stop a response that another
      # user asked for. Default: no other user can.
      attr_accessor :ai_cancel
      # The provider of the model, for the OpenTelemetry span: `anthropic`, `openai` and more.
      attr_accessor :ai_provider

      # The store of `Dovetail::Rails.webhooks`. Default: `RecordWebhookStore`, in the database.
      attr_accessor :webhook_store
      # The rooms that get each webhook delivery. Default: `webhooks`.
      attr_accessor :webhook_rooms
      # The wait in seconds before each new attempt of the outbox. Default: 5 seconds, 30 seconds,
      # 5 minutes, 30 minutes and 2 hours.
      attr_accessor :webhook_backoff
      # The most seconds of one attempt of the outbox. Default 10.
      attr_accessor :webhook_timeout
      # The seconds that a finished delivery stays for a member that joins later. Default: 7 days.
      attr_accessor :webhook_keep
      # The most bytes of the body of an inbox webhook. Default: 1 MB.
      attr_accessor :webhook_max_body
      # A proc that gets `(user, delivery)` and says if the user can ask for one more attempt.
      # Default: no user can.
      attr_accessor :webhook_manage
      # A proc that gets a URI and says if the outbox can send to it. Default: a public `https`
      # URL with a host name (`Dovetail::Webhooks.public_https?`).
      attr_accessor :webhook_allow_url
      # A proc that gets the name of an endpoint and gives `{ url:, secret: }`, for the endpoints
      # that your customers add.
      attr_accessor :webhook_endpoints
      # A proc that gets `(id, time)` and calls `Dovetail::Rails.webhooks.attempt(id)` at that
      # time. Default: the ActiveJob job `Dovetail::Rails::WebhookAttemptJob`.
      attr_accessor :webhook_scheduler
      # A proc that gets `(url, headers, body, timeout)`, sends the request and gives the HTTP
      # status. Default: Net::HTTP.
      attr_accessor :webhook_http

      # A callable that gets a user and says if the user is a support agent. An agent reads and
      # answers each conversation of `Dovetail::Rails.support`. Default: no user is an agent.
      attr_accessor :support_agent
      # The store of `Dovetail::Rails.support`. Default: `RecordSupportStore`, in the database.
      attr_accessor :support_store
      # A callable that gets `(message, conversation)` for each message of a customer or of an
      # agent, as to send an email to a customer that is away. An error of it goes to `on_error`.
      attr_accessor :support_on_message

      def initialize
        @webhook_rooms = Dovetail::Webhooks::ROOM
        @webhook_backoff = [5, 30, 300, 1800, 7200]
        @webhook_timeout = 10
        @webhook_keep = 7 * 86_400
        @webhook_max_body = 1_048_576
        @endpoint_workers = 4
        @lock_ttl = 30
        @comment_notify = true
        @ai_throttle = 0.05
        # A broadcast goes through ActionCable, so it reaches the members in each process.
        @fanout = CableFanout.new
        # The cursors come from Rails.cache, so each process gives the same cursors.
        @feed_log = CacheFeedLog.new(::Rails.cache)
      end

      def to_h = OPTIONS.to_h { |name| [name, public_send(name)] }.compact
    end
  end
end
