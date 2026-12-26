# frozen_string_literal: true

require "dovetail"
require "rails"
require "action_cable"
require "concurrent"
require_relative "rails/configuration"
require_relative "rails/cache_feed_log"
require_relative "rails/cache_job_store"
require_relative "rails/cache_tile_store"
require_relative "rails/cache_lock_store"
require_relative "rails/cache_ai_store"
require_relative "rails/model_locks"
require_relative "rails/model_comments"
require_relative "rails/cable_fanout"
require_relative "rails/model"
require_relative "rails/audited"
require_relative "rails/channel"
require_relative "rails/endpoints"
require_relative "rails/app"

module Dovetail
  # Dovetail for Rails: an ActionCable channel that speaks the protocol (`Dovetail::Channel`),
  # the model macros `broadcasts_dovetail` and `notifies_dovetail`, the auth hooks and a
  # generator (`rails generate dovetail:install`).
  #
  #   Dovetail::Rails.configure do |config|
  #     config.authenticate = ->(token) { User.find_by_dovetail_token(token) } # nil for a blank token
  #     config.authorize = ->(user, room, action) { user.can?(action, room) }
  #   end
  module Rails
    autoload :RecordNotificationStore, "dovetail/rails/record_notification_store"
    autoload :NotificationRecord, "dovetail/rails/record_notification_store"
    autoload :TracksJob, "dovetail/rails/tracks_job"
    autoload :RecordAuditStore, "dovetail/rails/record_audit_store"
    autoload :AuditEventRecord, "dovetail/rails/record_audit_store"
    autoload :AuditEventRoomRecord, "dovetail/rails/record_audit_store"
    autoload :RecordCommentStore, "dovetail/rails/record_comment_store"
    autoload :CommentRecord, "dovetail/rails/record_comment_store"
    autoload :RecordWebhookStore, "dovetail/rails/record_webhook_store"
    autoload :WebhookRecord, "dovetail/rails/record_webhook_store"
    autoload :WebhookRoomRecord, "dovetail/rails/record_webhook_store"
    autoload :WebhookAttemptJob, "dovetail/rails/webhook_attempt_job"
    autoload :RecordSupportStore, "dovetail/rails/record_support_store"
    autoload :SupportConversationRecord, "dovetail/rails/record_support_store"
    autoload :SupportMessageRecord, "dovetail/rails/record_support_store"

    class << self
      def config = @config ||= Configuration.new

      # Sets the hooks and the stores. Call it before the first connection.
      def configure
        raise "Dovetail::Rails: the server already started; configure it in an initializer" if @server

        yield config
      end

      # The seconds between two sweeps of the old awareness states.
      SWEEP_EVERY = 5

      # The server of this process. It starts on first use, with the configuration, and with
      # one awareness sweep for the process (not one for each subscription). The rooms of the
      # support agents are closed from the start. With `support_agent` or `support_store`, the
      # support desk starts with the server, so a member that joins gets the conversations.
      def server
        @server || SERVER_LOCK.synchronize do
          @server ||= Dovetail::Server.new(**config.to_h).tap do |made|
            @sweeper = Concurrent::TimerTask.execute(execution_interval: SWEEP_EVERY) { made.sweep_awareness }
            made.guard(&Dovetail::Support.guard(method(:support_agent?)))
            @support = support_desk(made) if config.support_agent || config.support_store
          end
        end
      end

      # Two requests can ask for the server at the same time. A Monitor, because a hook that the
      # configuration calls can ask for it too.
      SERVER_LOCK = Monitor.new
      private_constant :SERVER_LOCK

      # The timer of the awareness sweep, after the server started.
      attr_reader :sweeper

      # Notifies a user (a record with `id`, or an id) on the per-user room (ADR 0009).
      def notify(user, verb:, actor:, target:, **options)
        server.notify(user.respond_to?(:id) ? user.id.to_s : user.to_s, verb: verb, actor: actor, target: target, **options)
      end

      # The job tracker of this process (`Dovetail::Jobs::Tracker`): live status for long work.
      # The jobs are in `Rails.cache`, so a job worker and a web process see the same jobs.
      #
      #   Dovetail::Rails.jobs.run(name: "export", rooms: "user:#{user.id}") { |job| ... }
      def jobs
        HUB_LOCK.synchronize do
          @jobs ||= Dovetail::Jobs::Tracker.new(server, store: config.job_store || CacheJobStore.new(::Rails.cache))
        end
      end

      # The audit trail of this process (`Dovetail::Audit::Trail`), in the database
      # (`rails generate dovetail:audit`). A model with `audits_dovetail` records to it.
      #
      #   Dovetail::Rails.audit.record(action: "approved", actor: user_ref, target: invoice_ref)
      def audit
        HUB_LOCK.synchronize do
          @audit ||= Dovetail::Audit::Trail.new(server, store: config.audit_store || RecordAuditStore.new,
                                                        redact: config.audit_redact)
        end
      end

      # Runs the block with `actor` as the actor of the audit events that the models make.
      def with_actor(actor, &) = Current.set(actor: actor, &)

      # The record locks of this process (`Dovetail::Locks::Keeper`). The locks are in
      # `Rails.cache`, so each process sees the same locks. A record can be a model.
      #
      #   Dovetail::Rails.locks.acquire(note, current_user)
      def locks
        HUB_LOCK.synchronize do
          @locks ||= ModelLocks.new(server, store: config.lock_store || CacheLockStore.new(::Rails.cache),
                                            ttl: config.lock_ttl, can_take_over: config.lock_take_over)
        end
      end

      # Raises `Dovetail::Rails::Locked` unless `user` has the lock of `record`. Call it before a
      # write of the record:
      #
      #   rescue_from(Dovetail::Rails::Locked) { |error| render json: error.as_json, status: :locked }
      #   def update = Dovetail::Rails.lock!(@note, current_user) && @note.update!(note_params)
      def lock!(record, user)
        return true if locks.held_by?(record, user)

        raise Locked, locks.get(record)
      end

      # The comments of this process (`Dovetail::Comments::Board`), in the database
      # (`rails generate dovetail:comments`). A record can be a model.
      #
      #   Dovetail::Rails.comments.create(target: note, author: current_user, body: "Looks good")
      def comments
        HUB_LOCK.synchronize do
          @comments ||= ModelComments.new(server, store: config.comment_store || RecordCommentStore.new,
                                                  can_moderate: config.comment_moderate,
                                                  notify: config.comment_notify)
        end
      end

      # The support chat of this process (`Dovetail::Support::Desk`), in the database
      # (`rails generate dovetail:support`). `config.support_agent` says which users are agents.
      #
      #   Dovetail::Rails.support.start(customer: current_user, body: "My export is empty")
      def support
        made = server
        HUB_LOCK.synchronize { @support ||= support_desk(made) }
      end

      # The streamed AI responses of this process (`Dovetail::Ai::Responses`). The responses are
      # in `Rails.cache`, so a job worker can write a response that a web process serves.
      #
      #   Dovetail::Rails.ai.stream(rooms: "chat:#{chat.id}", requester: user) { |response| response << text }
      def ai
        HUB_LOCK.synchronize do
          @ai ||= Dovetail::Ai::Responses.new(server, store: config.ai_store || CacheAiStore.new(::Rails.cache),
                                                      throttle: config.ai_throttle, can_cancel: config.ai_cancel,
                                                      provider: config.ai_provider)
        end
      end

      # The webhook inbox and outbox of this process (`Dovetail::Webhooks::Hub`), in the database
      # (`rails generate dovetail:webhooks`). Each attempt of the outbox is an ActiveJob job.
      #
      #   Dovetail::Rails.webhooks.deliver("crm", event: "invoice.paid", payload: { id: invoice.id })
      def webhooks
        HUB_LOCK.synchronize { @webhooks ||= Dovetail::Webhooks::Hub.new(server, **webhook_options) }
      end

      # A Rack app for the notification endpoints. Mount it in the routes:
      # `mount Dovetail::Rails.notifications_app, at: "/dovetail/notifications"`.
      def notifications_app = Dovetail::NotificationsApp.new(-> { server })

      # The routes of Dovetail as one Rack app (ADR 0032): the WebSocket endpoint (`/ws`), the SSE
      # endpoint (`/sse`), the notification endpoints (`/notifications`), the record locks
      # (`/locks`), the comments (`/comments`), the AI responses (`/ai`), the webhooks
      # (`/webhooks`) and the support chat (`/support`). Mount it in the routes: `mount Dovetail::Rails.app => "/dovetail"`.
      def app
        @app ||= App.new(-> { hub }, notifications_app, Dovetail::LocksApp.new(-> { locks }),
                         Dovetail::CommentsApp.new(-> { comments }), Dovetail::AiApp.new(-> { ai }),
                         Dovetail::WebhooksApp.new(-> { webhooks }, max_body: config.webhook_max_body),
                         Dovetail::SupportApp.new(-> { support }))
      end

      # The WebSocket and SSE connections of this process. It starts on first use.
      def hub
        HUB_LOCK.synchronize { @hub ||= Endpoints::Hub.new(-> { server }, workers: config.endpoint_workers) }
      end

      private

      # The rule of `config.support_agent`. It reads the configuration at each call.
      def support_agent?(user) = config.support_agent&.call(user)

      def support_desk(server)
        Dovetail::Support::Desk.new(server, store: config.support_store || RecordSupportStore.new,
                                            agent: method(:support_agent?), on_message: config.support_on_message,
                                            on_error: config.on_error)
      end

      def webhook_options
        plan = config.webhook_scheduler || ->(id, at) { WebhookAttemptJob.set(wait_until: at).perform_later(id) }
        { store: config.webhook_store || RecordWebhookStore.new, rooms: config.webhook_rooms,
          backoff: config.webhook_backoff, timeout: config.webhook_timeout, keep: config.webhook_keep,
          can_manage: config.webhook_manage, allow_url: config.webhook_allow_url,
          endpoints: config.webhook_endpoints, scheduler: plan,
          http: config.webhook_http || Dovetail::Webhooks::NET_HTTP }
      end

      public

      HUB_LOCK = Mutex.new
      private_constant :HUB_LOCK

      # The dashboard tiles of this process (`Dovetail::Tiles::Board`): live numbers for the
      # members of a dashboard. The tiles are in `Rails.cache`, so a job worker and a web
      # process see the same tiles.
      #
      #   Dovetail::Rails.tiles.set("orders", dashboard: "sales", label: "Orders today", value: 120)
      #   Dovetail::Rails.tiles.increment("orders")
      def tiles
        HUB_LOCK.synchronize do
          @tiles ||= Dovetail::Tiles::Board.new(server, store: config.tile_store || CacheTileStore.new(::Rails.cache),
                                                        throttle: config.tile_throttle || 1)
        end
      end

      # Forgets the server and the configuration. For tests.
      def reset!
        @tiles&.stop
        @tiles = nil
        @hub&.stop
        @hub = nil
        @app = nil
        @sweeper&.shutdown
        @sweeper = nil
        @jobs = nil
        @audit = nil
        @locks = nil
        @comments&.stop
        @comments = nil
        @ai&.stop
        @ai = nil
        @webhooks&.stop
        @webhooks = nil
        @support&.stop
        @support = nil
        @server = nil
        @config = nil
      end
    end

    # Loads Dovetail into a Rails app.
    class Railtie < ::Rails::Railtie
      initializer "dovetail.model" do
        ActiveSupport.on_load(:active_record) do
          include Dovetail::Rails::Model
          include Dovetail::Rails::Audited
        end
      end
    end
  end
end
