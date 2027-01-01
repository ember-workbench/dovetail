# frozen_string_literal: true

module Dovetail
  module Rails
    # The model macros. A Rails app gets them on each ActiveRecord model.
    module Model
      extend ActiveSupport::Concern

      class_methods do
        # Sends the record as a JSON:API document to the store feed after each commit, and a
        # delete after a destroy (ADR 0004).
        #
        #   broadcasts_dovetail to: ->(note) { "note:#{note.id}" }, attributes: %i[title body]
        #
        # `to` is a room, a list of rooms, a method name or a proc. `type` is the JSON:API type
        # (default: the model name, as `note`). `attributes` is the allowlist of the attributes
        # to send. `document` is a proc that makes the document. Give one of them: each member of
        # the room gets the document, so the default is not "each column".
        def broadcasts_dovetail(to:, type: nil, attributes: nil, document: nil)
          missing = "broadcasts_dovetail needs attributes: (an allowlist) or document:"
          raise ArgumentError, missing unless attributes || document

          after_commit(on: %i[create update]) do
            doc = document ? document.call(self) : Model.document(self, type, attributes)
            Model.rooms(self, to).each { |room| Dovetail::Rails.server.publish(room, doc) }
          end
          after_commit(on: :destroy) do
            ref = { "type" => type || Model.type_of(self), "id" => id.to_s }
            Model.rooms(self, to).each { |room| Dovetail::Rails.server.remove(room, ref) }
          end
        end

        # Notifies users after the commit of a new record (ADR 0009).
        #
        #   notifies_dovetail to: :recipient, verb: "commented", actor: :author, target: :note
        #
        # `to` gives a user or a list of users (records or ids). `actor` and `target` give a
        # record or a JSON:API identifier. `target` is the record itself by default. Each one is
        # a method name, a proc or a value.
        def notifies_dovetail(to:, verb:, actor:, target: nil, on: :create)
          after_commit(on: on) do
            recipients = Array(Model.resolve(self, to)).compact
            recipients.each do |user|
              Dovetail::Rails.notify(user, verb: verb, actor: Model.identifier(Model.resolve(self, actor)),
                                           target: Model.identifier(target ? Model.resolve(self, target) : self))
            end
          end
        end
      end

      class << self
        def resolve(record, value)
          case value
          when Proc then value.call(record)
          when Symbol then record.public_send(value)
          else value
          end
        end

        def rooms(record, to) = Array(resolve(record, to)).map(&:to_s)

        def type_of(record) = record.model_name.singular.dasherize

        def identifier(value)
          return value.to_h.transform_keys(&:to_s) unless value.respond_to?(:model_name)

          { "type" => type_of(value), "id" => value.id.to_s }
        end

        # The document of the allowlist: each attribute as JSON, with a camelCase key.
        def document(record, type, names)
          attributes = names.to_h { |name| [name.to_s.camelize(:lower), record.public_send(name).as_json] }
          { "data" => { "type" => type || type_of(record), "id" => record.id.to_s, "attributes" => attributes } }
        end
      end
    end
  end
end
