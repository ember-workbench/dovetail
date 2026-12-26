# frozen_string_literal: true

require "active_job"

module Dovetail
  module Rails
    # One attempt of an outbox delivery, in the job queue of the app. `Dovetail::Rails.webhooks`
    # plans it for each attempt, so an attempt is not lost when a process stops.
    class WebhookAttemptJob < ::ActiveJob::Base
      def perform(id) = Dovetail::Rails.webhooks.attempt(id)
    end
  end
end
