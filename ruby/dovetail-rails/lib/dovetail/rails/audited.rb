# frozen_string_literal: true

require "active_support"
require "active_support/current_attributes"

module Dovetail
  module Rails
    # Who does the work of this request or job: the actor of the audit events that the models
    # make. Set it one time, as in a `before_action`:
    #
    #   before_action { Dovetail::Rails::Current.actor = current_user }
    class Current < ActiveSupport::CurrentAttributes
      attribute :actor
    end

    # The model macro of the audit trail. A Rails app gets it on each ActiveRecord model.
    module Audited
      extend ActiveSupport::Concern

      # The columns that say nothing about what a person did.
      IGNORED = %w[id created_at updated_at lock_version].freeze

      class_methods do
        # Records an audit event after each commit of a create, an update and a destroy:
        #
        #   audits_dovetail
        #   audits_dovetail only: %i[title state], rooms: ->(note) { ["audit:note:#{note.id}", "team:#{note.team_id}"] }
        #
        # `only` and `except` pick the attributes whose changes go into the events. An update
        # that changes none of them makes no event. `rooms`: default the audit room of the
        # record. `actor`: a method name, a proc or a record; default
        # `Dovetail::Rails::Current.actor`. `type`: the JSON:API type (default: the model name).
        # `metadata`: a hash, or a proc that gets the record.
        # skillsaw-exempt CQ-PARAM: Public API. Each parameter is a keyword option.
        def audits_dovetail(only: nil, except: nil, rooms: nil, actor: nil, type: nil, metadata: nil)
          options = { only: only&.map(&:to_s), except: IGNORED + Array(except).map(&:to_s), rooms: rooms,
                      actor: actor, type: type, metadata: metadata }
          after_commit(on: :create) { Audited.record(self, "created", options) }
          after_commit(on: :update) { Audited.record(self, "updated", options) }
          after_commit(on: :destroy) { Audited.record(self, "deleted", options) }
        end
      end

      class << self
        def record(model, action, options)
          changes = action == "deleted" ? nil : changes_of(model, options)
          return if action == "updated" && changes.empty?

          Dovetail::Rails.audit.record(action: action, target: target_of(model, options),
                                       actor: actor_of(model, options),
                                       changes: changes, rooms: options[:rooms] && Model.rooms(model, options[:rooms]),
                                       metadata: Model.resolve(model, options[:metadata]) || {})
        end

        private

        def target_of(model, options) = { "type" => options[:type] || Model.type_of(model), "id" => model.id.to_s }

        def actor_of(model, options)
          actor = options[:actor] ? Model.resolve(model, options[:actor]) : Current.actor
          actor && Model.identifier(actor)
        end

        # The changes of the last save, with camelCase keys, as the store feed has the attributes.
        def changes_of(model, options)
          picked = model.saved_changes.except(*options[:except])
          picked = picked.slice(*options[:only]) if options[:only]
          picked.to_h { |name, change| [name.camelize(:lower), change.as_json] }
        end
      end
    end
  end
end
