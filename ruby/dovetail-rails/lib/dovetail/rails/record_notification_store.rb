# frozen_string_literal: true

require "active_record"

module Dovetail
  module Rails
    # A row of `dovetail_notifications` (`rails generate dovetail:install`).
    class NotificationRecord < ActiveRecord::Base
      self.table_name = "dovetail_notifications"
    end

    # The notifications of each user in the database, so each process sees the same
    # notifications. It has the methods of `Dovetail::MemoryNotificationStore`.
    class RecordNotificationStore
      def add(user_id, notification)
        attributes = notification["attributes"]
        NotificationRecord.create!(uid: notification["id"], user_id: user_id, payload: JSON.generate(notification),
                                   read_at: attributes["readAt"], archived_at: attributes["archivedAt"])
      end

      def get(user_id, id) = (record = scope(user_id).find_by(uid: id)) && resource(record)

      def list(user_id, filter: "all", before: nil, limit: 20)
        limit = limit.to_i.clamp(1, 100)
        rows = filtered(scope(user_id), filter).order(id: :desc)
        if before
          anchor = scope(user_id).find_by(uid: before) or return { data: [], next: nil }
          rows = rows.where(id: ...anchor.id)
        end
        rows = rows.limit(limit + 1).to_a
        data = rows.first(limit).map { |record| resource(record) }
        { data: data, next: rows.size > limit ? data.last["id"] : nil }
      end

      def update(user_id, id, changes)
        NotificationRecord.transaction do
          record = scope(user_id).lock.find_by(uid: id)
          change(record, changes) if record
        end
      end

      def mark_all_read(user_id, at)
        NotificationRecord.transaction do
          filtered(scope(user_id).lock, "unread").order(:id).map { |record| change(record, "readAt" => at) }
        end
      end

      def unread_count(user_id) = filtered(scope(user_id), "unread").count

      private

      def scope(user_id) = NotificationRecord.where(user_id: user_id.to_s)
      def resource(record) = JSON.parse(record.payload)

      def filtered(rows, filter)
        case filter
        when "all" then rows.where(archived_at: nil)
        when "unread" then rows.where(archived_at: nil, read_at: nil)
        when "archived" then rows.where.not(archived_at: nil)
        else raise ArgumentError, "unknown filter"
        end
      end

      # The times are in one JSON column, so the caller locks the row before it reads it. Without the
      # lock, one of two changes at the same time is lost.
      def change(record, changes)
        notification = resource(record)
        attributes = notification["attributes"].merge!(changes.slice("readAt", "seenAt", "archivedAt"))
        record.update!(payload: JSON.generate(notification), read_at: attributes["readAt"],
                       archived_at: attributes["archivedAt"])
        notification
      end
    end
  end
end
