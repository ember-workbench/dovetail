# frozen_string_literal: true

require "active_record"

module Dovetail
  module Rails
    # A row of `dovetail_webhooks` (`rails generate dovetail:webhooks`).
    class WebhookRecord < ActiveRecord::Base
      self.table_name = "dovetail_webhooks"
    end

    # A room of a delivery: a row of `dovetail_webhook_rooms`.
    class WebhookRoomRecord < ActiveRecord::Base
      self.table_name = "dovetail_webhook_rooms"
    end

    # The webhook deliveries in the database, so the web processes and the job workers have the
    # same deliveries. It has the methods of `Dovetail::Webhooks::MemoryStore`. The unique index
    # of `uid` refuses a second delivery with one id, so the inbox takes a webhook only once.
    class RecordWebhookStore
      def create(delivery, rooms, body)
        WebhookRecord.transaction(requires_new: true) do
          record = WebhookRecord.create!(uid: delivery["id"], created_at: Time.current, **columns(delivery, body))
          rooms.each { |room| WebhookRoomRecord.create!(room: room, webhook_id: record.id) }
        end
        true
      rescue ActiveRecord::RecordNotUnique
        false
      end

      def save(delivery, _rooms, body, expires_at)
        WebhookRecord.where(uid: delivery["id"]).update_all(columns(delivery, body).merge(expires_at: expires_at))
        nil
      end

      def load(id)
        record = WebhookRecord.find_by(uid: id)
        record && [JSON.parse(record.payload), WebhookRoomRecord.where(webhook_id: record.id).order(:id).pluck(:room),
                   record.body]
      end

      def list(room, now, limit)
        WebhookRecord.where(id: WebhookRoomRecord.where(room: room).select(:webhook_id))
                     .where("expires_at IS NULL OR expires_at > ?", now)
                     .order(id: :desc).limit(limit).map { |record| JSON.parse(record.payload) }.reverse
      end

      def due(now)
        WebhookRecord.where(direction: "out", state: %w[pending retrying])
                     .where("next_attempt_at IS NULL OR next_attempt_at <= ?", now).order(:id).pluck(:uid)
      end

      # Deletes the deliveries that are expired. Call it from a schedule. Gives the number of them.
      def sweep(now = Time.current)
        ids = WebhookRecord.where(expires_at: ..now).pluck(:id)
        WebhookRoomRecord.where(webhook_id: ids).delete_all
        WebhookRecord.where(id: ids).delete_all
      end

      private

      def columns(delivery, body)
        a = delivery["attributes"]
        { direction: a["direction"], state: a["state"], payload: JSON.generate(delivery), body: body,
          next_attempt_at: a["nextAttemptAt"] && Time.iso8601(a["nextAttemptAt"]) }
      end
    end
  end
end
