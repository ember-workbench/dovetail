# frozen_string_literal: true

require "active_record"

module Dovetail
  module Rails
    # A row of `dovetail_comments` (`rails generate dovetail:comments`).
    class CommentRecord < ActiveRecord::Base
      self.table_name = "dovetail_comments"
    end

    # The comments in the database, so each process has the same comments. It has the methods of
    # `Dovetail::Comments::MemoryStore`.
    class RecordCommentStore
      def get(id) = resource(CommentRecord.find_by(uid: id))

      def save(comment)
        target = comment["relationships"]["target"]["data"]
        record = CommentRecord.find_or_initialize_by(uid: comment["id"])
        record.created_at ||= Time.current
        record.update!(target_type: target["type"], target_id: target["id"], payload: JSON.generate(comment))
        nil
      rescue ActiveRecord::RecordNotUnique
        # Two processes made the same comment at the same time: the second one stores its state.
        retry
      end

      def list(target)
        type, id = Dovetail::Comments.identifier(target).values_at("type", "id")
        CommentRecord.where(target_type: type, target_id: id).order(:id).map { |record| resource(record) }
      end

      private

      def resource(record) = record && JSON.parse(record.payload)
    end
  end
end
