# frozen_string_literal: true

module Dovetail
  module Rails
    # Live status for an ActiveJob job. Include it, and the members of the rooms see the job
    # from the queue to its end, with no more code:
    #
    #   class ExportJob < ApplicationJob
    #     include Dovetail::Rails::TracksJob
    #     tracks_dovetail rooms: ->(job) { "user:#{job.arguments.first}" }
    #
    #     def perform(user_id)
    #       rows.each_with_index { |row, index| write(row); dovetail_job.progress(index + 1, rows.size) }
    #       { "url" => url } # the result of the job
    #     end
    #   end
    #
    # The id of the job is the `job_id` of ActiveJob. A job with no `tracks_dovetail` goes to
    # its own room, `job:<job_id>`.
    module TracksJob
      extend ActiveSupport::Concern

      # Keeps what `perform` gives, as the result of the job.
      module Result
        def perform(...)
          @dovetail_result = super
        end
      end

      included do
        class_attribute :dovetail_tracking, instance_accessor: false, default: {}
        after_enqueue { |job| TracksJob.queued(job) }
        around_perform { |job, block| TracksJob.perform(job, &block) }
      end

      class_methods do
        # `rooms`: a room, a list of rooms, or a proc that gets the job. `name`: the kind of
        # work (default: the class name, as `export` for `ExportJob`). `result: false` keeps the
        # value of `perform` off the job, because each member of the room reads the result.
        # `attributes`: a hash, or a proc that gets the job, with more attributes of the resource.
        def tracks_dovetail(rooms: nil, name: nil, result: true, attributes: nil)
          self.dovetail_tracking = { rooms: rooms, name: name, result: result, attributes: attributes }
        end
      end

      # The handle of the job in work: `progress`, `log` and `running(message)`.
      attr_accessor :dovetail_job

      class << self
        def queued(job)
          tracking = job.class.dovetail_tracking
          more = resolve(job, tracking[:attributes]) || {}
          Dovetail::Rails.jobs.start(
            id: job.job_id, name: tracking[:name] || job.class.name.demodulize.underscore.delete_suffix("_job"),
            rooms: resolve(job, tracking[:rooms]), attributes: { "queue" => job.queue_name }.merge(more)
          )
        end

        def perform(job)
          handle = job.dovetail_job = Dovetail::Rails.jobs.attach(job.job_id) || queued(job)
          job.singleton_class.prepend(Result)
          handle.running
          yield
          keep = job.class.dovetail_tracking.fetch(:result, true)
          handle.succeed(keep ? job.instance_variable_get(:@dovetail_result) : nil)
        rescue StandardError => e
          handle&.fail(e)
          raise
        end

        private

        def resolve(job, value) = value.respond_to?(:call) ? value.call(job) : value
      end
    end
  end
end
