# frozen_string_literal: true

module Dovetail
  module Rails
    # The keeper of `Dovetail::Rails.locks`: a record can be a model, and its type is then the
    # JSON:API type of the model (`note` for `Note`).
    class ModelLocks < Dovetail::Locks::Keeper
      def acquire(target, user) = super(Model.identifier(target), user)
      def take_over(target, user) = super(Model.identifier(target), user)
      def release(target, user) = super(Model.identifier(target), user)
      def get(target) = super(Model.identifier(target))
      def held_by?(target, user) = super(Model.identifier(target), user)
      def can_take_over?(target, user) = super(Model.identifier(target), user)
    end

    # A user tried to write a record with no lock on it for that user. `lock` is the lock of the
    # other user, or nil when no user has the lock.
    class Locked < StandardError
      attr_reader :lock

      def initialize(lock)
        @lock = lock
        name = lock && (lock["attributes"]["holderName"] || "Another user")
        super(name ? "#{name} has the lock of this record" : "The record is not locked: no user has the lock")
      end

      # A JSON:API error document, for the answer of a controller (status 423).
      def as_json(*)
        { "errors" => [{ "status" => "423", "code" => "locked", "title" => message }], "meta" => { "lock" => lock } }
      end
    end
  end
end
